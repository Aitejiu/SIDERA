#include <CommonCrypto/CommonDigest.h>
#include <errno.h>
#include <inttypes.h>
#include <libproc.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/sysctl.h>
#include <sys/types.h>
#include <unistd.h>

#define SCHEMA "workbench.macos-process-observer/1"
#define MAX_ARGC 4096
#define MAX_ARGS_BYTES (16u * 1024u * 1024u)

static const char *errno_name(int value) {
  switch (value) {
    case 0: return "OK";
    case ESRCH: return "ESRCH";
    case EPERM: return "EPERM";
    case EACCES: return "EACCES";
    case EINVAL: return "EINVAL";
    case ENOMEM: return "ENOMEM";
    case ENOENT: return "ENOENT";
    default: return "ERRNO";
  }
}

static void sha256_hex(const unsigned char *bytes, size_t length, char out[65]) {
  unsigned char digest[CC_SHA256_DIGEST_LENGTH];
  CC_SHA256(bytes, (CC_LONG)length, digest);
  for (int index = 0; index < CC_SHA256_DIGEST_LENGTH; index += 1) {
    sprintf(out + index * 2, "%02x", digest[index]);
  }
  out[64] = '\0';
}

typedef struct {
  int kind; /* 0 ok, 1 gone, 2 unknown */
  int err;
  int argc;
  char hash[65];
} ArgvResult;

static void read_argv_hash(pid_t pid, ArgvResult *result) {
  memset(result, 0, sizeof(*result));
  int mib[3] = {CTL_KERN, KERN_PROCARGS2, pid};
  size_t size = 0;
  errno = 0;
  if (sysctl(mib, 3, NULL, &size, NULL, 0) != 0) {
    result->kind = errno == ESRCH ? 1 : 2;
    result->err = errno;
    return;
  }
  if (size < sizeof(int) || size > MAX_ARGS_BYTES) {
    result->kind = 2;
    result->err = EINVAL;
    return;
  }
  unsigned char *buffer = malloc(size);
  if (buffer == NULL) {
    result->kind = 2;
    result->err = ENOMEM;
    return;
  }
  errno = 0;
  if (sysctl(mib, 3, buffer, &size, NULL, 0) != 0) {
    result->kind = errno == ESRCH ? 1 : 2;
    result->err = errno;
    memset(buffer, 0, size);
    free(buffer);
    return;
  }
  if (size < sizeof(int)) {
    result->kind = 2;
    result->err = EINVAL;
    memset(buffer, 0, size);
    free(buffer);
    return;
  }
  int argc = 0;
  memcpy(&argc, buffer, sizeof(argc));
  if (argc < 0 || argc > MAX_ARGC) {
    result->kind = 2;
    result->err = EINVAL;
    memset(buffer, 0, size);
    free(buffer);
    return;
  }
  size_t offset = sizeof(int);
  while (offset < size && buffer[offset] != '\0') offset += 1;
  if (offset >= size) {
    result->kind = 2;
    result->err = EINVAL;
    memset(buffer, 0, size);
    free(buffer);
    return;
  }
  offset += 1;
  while (offset < size && buffer[offset] == '\0') offset += 1;

  CC_SHA256_CTX context;
  CC_SHA256_Init(&context);
  unsigned char argc_bytes[4] = {
    (unsigned char)((unsigned)argc >> 24),
    (unsigned char)((unsigned)argc >> 16),
    (unsigned char)((unsigned)argc >> 8),
    (unsigned char)(unsigned)argc
  };
  CC_SHA256_Update(&context, argc_bytes, sizeof(argc_bytes));
  for (int index = 0; index < argc; index += 1) {
    size_t start = offset;
    while (offset < size && buffer[offset] != '\0') offset += 1;
    if (offset >= size) {
      result->kind = 2;
      result->err = EINVAL;
      memset(buffer, 0, size);
      free(buffer);
      return;
    }
    CC_SHA256_Update(&context, buffer + start, (CC_LONG)(offset - start));
    unsigned char separator = 0;
    CC_SHA256_Update(&context, &separator, 1);
    offset += 1;
  }
  unsigned char digest[CC_SHA256_DIGEST_LENGTH];
  CC_SHA256_Final(digest, &context);
  for (int index = 0; index < CC_SHA256_DIGEST_LENGTH; index += 1) {
    sprintf(result->hash + index * 2, "%02x", digest[index]);
  }
  result->hash[64] = '\0';
  result->kind = 0;
  result->argc = argc;
  memset(buffer, 0, size);
  free(buffer);
}

static int classify_stat(size_t received, int error) {
  if (received == sizeof(struct proc_bsdinfo)) return 0;
  if (received == 0 && error == ESRCH) return 1;
  return 2;
}

static int classify_second(
  size_t received,
  int error,
  int pid_matches,
  int terminal,
  int start_matches
) {
  if (received == sizeof(struct proc_bsdinfo)) {
    if (!pid_matches) return 2;
    if (terminal) return 1;
    if (!start_matches) return 2;
    return 0;
  }
  if (received == 0 && error == ESRCH) return 1;
  return 2;
}

static int self_test(void) {
  struct {
    const char *name;
    size_t received;
    int error;
    int expected;
    int actual;
  } cases[] = {
    {"full_stat", sizeof(struct proc_bsdinfo), 0, 0, 0},
    {"esrch", 0, ESRCH, 1, 0},
    {"eperm", 0, EPERM, 2, 0},
    {"eacces", 0, EACCES, 2, 0},
    {"einval", 0, EINVAL, 2, 0},
    {"short_read", sizeof(struct proc_bsdinfo) - 1, 0, 2, 0},
    {"zero_without_errno", 0, 0, 2, 0}
  };
  struct {
    const char *name;
    size_t received;
    int error;
    int pid_matches;
    int terminal;
    int start_matches;
    int expected;
    int actual;
  } second_cases[] = {
    {"second_ok", sizeof(struct proc_bsdinfo), 0, 1, 0, 1, 0, 0},
    {"second_terminal", sizeof(struct proc_bsdinfo), 0, 1, 1, 1, 1, 0},
    {"second_pid_mismatch", sizeof(struct proc_bsdinfo), 0, 0, 0, 1, 2, 0},
    {"second_start_changed", sizeof(struct proc_bsdinfo), 0, 1, 0, 0, 2, 0},
    {"second_esrch", 0, ESRCH, 0, 0, 0, 1, 0},
    {"second_eperm", 0, EPERM, 0, 0, 0, 2, 0}
  };
  int failed = 0;
  printf("{\"schema\":\"%s\",\"mode\":\"self-test\",\"cases\":[", SCHEMA);
  for (size_t index = 0; index < sizeof(cases) / sizeof(cases[0]); index += 1) {
    cases[index].actual = classify_stat(cases[index].received, cases[index].error);
    int pass = cases[index].actual == cases[index].expected;
    if (!pass) failed = 1;
    printf("%s{\"name\":\"%s\",\"received\":%zu,\"errno\":\"%s\",\"expected\":%d,\"actual\":%d,\"pass\":%s}",
      index == 0 ? "" : ",",
      cases[index].name,
      cases[index].received,
      errno_name(cases[index].error),
      cases[index].expected,
      cases[index].actual,
      pass ? "true" : "false");
  }
  for (size_t index = 0; index < sizeof(second_cases) / sizeof(second_cases[0]); index += 1) {
    second_cases[index].actual = classify_second(
      second_cases[index].received,
      second_cases[index].error,
      second_cases[index].pid_matches,
      second_cases[index].terminal,
      second_cases[index].start_matches
    );
    int pass = second_cases[index].actual == second_cases[index].expected;
    if (!pass) failed = 1;
    printf(",%s{\"name\":\"%s\",\"expected\":%d,\"actual\":%d,\"pass\":%s}",
      index == 0 ? "" : "",
      second_cases[index].name,
      second_cases[index].expected,
      second_cases[index].actual,
      pass ? "true" : "false");
  }
  printf("],\"pass\":%s}\n", failed ? "false" : "true");
  return failed ? 1 : 0;
}

static int valid_hash(const char *value) {
  if (strlen(value) != 64) return 0;
  for (int index = 0; index < 64; index += 1) {
    char c = value[index];
    if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return 0;
  }
  return 1;
}

int main(int argc, char **argv) {
  pid_t pid = 0;
  int have_expect_start = 0;
  uint64_t expect_sec = 0;
  unsigned expect_usec = 0;
  const char *expect_argv = NULL;
  int self = 0;
  for (int index = 1; index < argc; index += 1) {
    if (strcmp(argv[index], "--self-test") == 0) {
      self = 1;
    } else if (strcmp(argv[index], "--pid") == 0 && index + 1 < argc) {
      char *end = NULL;
      long parsed = strtol(argv[++index], &end, 10);
      if (end == NULL || *end != '\0' || parsed <= 1 || parsed > INT32_MAX) {
        fprintf(stderr, "invalid pid\n");
        return 64;
      }
      pid = (pid_t)parsed;
    } else if (strcmp(argv[index], "--expect-start") == 0 && index + 1 < argc) {
      char *end = NULL;
      unsigned long long sec = strtoull(argv[++index], &end, 10);
      if (end == NULL || *end != '.') {
        fprintf(stderr, "invalid expect-start\n");
        return 64;
      }
      char *use_end = NULL;
      unsigned long usec = strtoul(end + 1, &use_end, 10);
      if (use_end == NULL || *use_end != '\0' || usec > 999999) {
        fprintf(stderr, "invalid expect-start\n");
        return 64;
      }
      expect_sec = (uint64_t)sec;
      expect_usec = (unsigned)usec;
      have_expect_start = 1;
    } else if (strcmp(argv[index], "--expect-argv") == 0 && index + 1 < argc) {
      expect_argv = argv[++index];
      if (!valid_hash(expect_argv)) {
        fprintf(stderr, "invalid expect-argv\n");
        return 64;
      }
    } else {
      fprintf(stderr, "usage: %s --pid <pid> [--expect-start <sec.usec> --expect-argv <sha256>] | --self-test\n", argv[0]);
      return 64;
    }
  }
  if (self) return self_test();
  if (pid <= 1 || ((have_expect_start || expect_argv != NULL) && (!have_expect_start || expect_argv == NULL))) {
    fprintf(stderr, "pid and a complete expected identity are required\n");
    return 64;
  }
  if (pid == getpid()) {
    printf("{\"schema\":\"%s\",\"mode\":\"sample\",\"pid\":%d,\"status\":\"unknown\",\"verdict\":\"unknown\",\"error\":\"self_target\"}\n", SCHEMA, pid);
    return 0;
  }

  struct proc_bsdinfo info;
  memset(&info, 0, sizeof(info));
  errno = 0;
  size_t received = (size_t)proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info));
  int status = classify_stat(received, errno);
  if (status == 1) {
    printf("{\"schema\":\"%s\",\"mode\":\"sample\",\"pid\":%d,\"status\":\"gone\",\"verdict\":\"gone\",\"error\":\"ESRCH\"}\n", SCHEMA, pid);
    return 0;
  }
  if (status == 2) {
    printf("{\"schema\":\"%s\",\"mode\":\"sample\",\"pid\":%d,\"status\":\"unknown\",\"verdict\":\"unknown\",\"error\":\"%s\",\"errno\":%d}\n",
      SCHEMA, pid, received == 0 ? errno_name(errno) : "short_read", errno);
    return 0;
  }
  if (info.pbi_pid != (uint32_t)pid) {
    printf("{\"schema\":\"%s\",\"mode\":\"sample\",\"pid\":%d,\"status\":\"unknown\",\"verdict\":\"unknown\",\"error\":\"pid_mismatch\"}\n", SCHEMA, pid);
    return 0;
  }
  if (info.pbi_status == SZOMB) {
    printf("{\"schema\":\"%s\",\"mode\":\"sample\",\"pid\":%d,\"status\":\"gone\",\"verdict\":\"gone\",\"zombie\":true,\"error\":\"zombie\"}\n", SCHEMA, pid);
    return 0;
  }

  ArgvResult argv_result;
  read_argv_hash(pid, &argv_result);
  if (argv_result.kind == 1) {
    printf("{\"schema\":\"%s\",\"mode\":\"sample\",\"pid\":%d,\"status\":\"gone\",\"verdict\":\"gone\",\"error\":\"ESRCH\"}\n", SCHEMA, pid);
    return 0;
  }
  if (argv_result.kind == 2) {
    printf("{\"schema\":\"%s\",\"mode\":\"sample\",\"pid\":%d,\"status\":\"unknown\",\"verdict\":\"unknown\",\"error\":\"argv_%s\",\"startMicros\":\"%" PRIu64 ".%06u\"}\n",
      SCHEMA, pid, errno_name(argv_result.err), info.pbi_start_tvsec, (unsigned)info.pbi_start_tvusec);
    return 0;
  }

  struct proc_bsdinfo again;
  memset(&again, 0, sizeof(again));
  errno = 0;
  size_t received_again = (size_t)proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &again, sizeof(again));
  int second = classify_second(
    received_again,
    errno,
    again.pbi_pid == (uint32_t)pid,
    again.pbi_status == SZOMB,
    again.pbi_start_tvsec == info.pbi_start_tvsec && again.pbi_start_tvusec == info.pbi_start_tvusec
  );
  if (second == 1) {
    if (received_again == sizeof(struct proc_bsdinfo) && again.pbi_status == SZOMB) {
      printf("{\"schema\":\"%s\",\"mode\":\"sample\",\"pid\":%d,\"status\":\"gone\",\"verdict\":\"gone\",\"zombie\":true,\"error\":\"zombie\"}\n", SCHEMA, pid);
    } else {
      printf("{\"schema\":\"%s\",\"mode\":\"sample\",\"pid\":%d,\"status\":\"gone\",\"verdict\":\"gone\",\"error\":\"ESRCH\"}\n", SCHEMA, pid);
    }
    return 0;
  }
  if (second == 2) {
    printf("{\"schema\":\"%s\",\"mode\":\"sample\",\"pid\":%d,\"status\":\"unknown\",\"verdict\":\"unknown\",\"error\":\"second_observation_mismatch\"}\n", SCHEMA, pid);
    return 0;
  }

  char identity_material[256];
  snprintf(identity_material, sizeof(identity_material), "%d:%" PRIu64 ":%06u:%s",
    pid, info.pbi_start_tvsec, (unsigned)info.pbi_start_tvusec, argv_result.hash);
  char identity_hash[65];
  sha256_hex((const unsigned char *)identity_material, strlen(identity_material), identity_hash);

  int start_changed = 0;
  int argv_changed = 0;
  if (have_expect_start) {
    start_changed = info.pbi_start_tvsec != expect_sec || (unsigned)info.pbi_start_tvusec != expect_usec;
    argv_changed = strcmp(argv_result.hash, expect_argv) != 0;
  }
  const char *verdict = "observed";
  if (have_expect_start) verdict = (start_changed || argv_changed) ? "changed" : "match";

  printf("{\"schema\":\"%s\",\"mode\":\"sample\",\"pid\":%d,\"status\":\"ok\",\"startSec\":%" PRIu64 ",\"startUsec\":%u,\"startMicros\":\"%" PRIu64 ".%06u\",\"argvCount\":%d,\"argvHash\":\"%s\",\"identityHash\":\"%s\",\"verdict\":\"%s\"",
    SCHEMA, pid, info.pbi_start_tvsec, (unsigned)info.pbi_start_tvusec,
    info.pbi_start_tvsec, (unsigned)info.pbi_start_tvusec,
    argv_result.argc, argv_result.hash, identity_hash, verdict);
  if (have_expect_start) {
    printf(",\"startChanged\":%s,\"argvChanged\":%s", start_changed ? "true" : "false", argv_changed ? "true" : "false");
  }
  printf(",\"error\":null}\n");
  return 0;
}
