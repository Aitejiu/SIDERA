import { useCallback, useEffect, useRef, useState } from 'react';

import { chatApi, listAllInputs, listAllRecords } from '../../shared/api/client.js';
import { mergeInputs, mergeRecords, parseSseFrames } from './chatRecords.js';
import type { ChatInput, ChatRecord, ChatSummary } from './types.js';

export type StreamState = 'loading' | 'live' | 'reconnecting' | 'error';

interface ChatData {
  readonly chat: ChatSummary;
  readonly inputs: readonly ChatInput[];
  readonly records: readonly ChatRecord[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly streamState: StreamState;
  refresh: () => Promise<void>;
  retry: () => void;
  /** Apply an externally read authoritative Chat with the same revision-first guard. */
  applyAuthoritativeChat: (next: ChatSummary) => { readonly applied: boolean; readonly chat: ChatSummary };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function useChatData(
  chatId: string,
  initialChat: ChatSummary,
  onChatChanged: (chat: ChatSummary) => void
): ChatData {
  const [chat, setChat] = useState<ChatSummary>(initialChat);
  const chatRef = useRef(initialChat);
  const [inputs, setInputs] = useState<readonly ChatInput[]>([]);
  const [records, setRecords] = useState<readonly ChatRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [streamState, setStreamState] = useState<StreamState>('loading');
  const [generation, setGeneration] = useState(0);
  const cursorRef = useRef(0);
  const chatRevisionRef = useRef(initialChat.revision);
  const chatUpdatedAtRef = useRef(initialChat.updatedAt);
  const chatReadSeqRef = useRef(0);
  const lastAppliedChatReadRef = useRef(0);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshInputsPendingRef = useRef(false);
  const pageEpochRef = useRef(0);
  const liveRef = useRef(false);
  const pageControllerRef = useRef<AbortController | null>(null);

  const applyChat = useCallback(
    (next: ChatSummary, readToken: number) => {
      if (!liveRef.current || next.chatId !== chatId) return;
      if (next.revision < chatRevisionRef.current) return;
      if (next.revision === chatRevisionRef.current) {
        if (next.updatedAt < chatUpdatedAtRef.current) return;
        if (
          next.updatedAt === chatUpdatedAtRef.current &&
          readToken <= lastAppliedChatReadRef.current
        ) {
          return;
        }
      }
      chatRevisionRef.current = next.revision;
      chatUpdatedAtRef.current = next.updatedAt;
      lastAppliedChatReadRef.current = Math.max(
        lastAppliedChatReadRef.current,
        readToken
      );
      chatRef.current = next;
      setChat(next);
      onChatChanged(next);
    },
    [chatId, onChatChanged]
  );

  const beginChatRead = useCallback(() => {
    chatReadSeqRef.current += 1;
    return chatReadSeqRef.current;
  }, []);

  const applyAuthoritativeChat = useCallback(
    (next: ChatSummary) => {
      const before = chatRef.current;
      applyChat(next, beginChatRead());
      return { applied: chatRef.current !== before, chat: chatRef.current };
    },
    [applyChat, beginChatRead]
  );

  const refreshInputs = useCallback(async (epoch: number) => {
    if (!liveRef.current) return;
    const signal = pageControllerRef.current?.signal;
    const next = await listAllInputs(chatId, signal);
    if (!liveRef.current || pageEpochRef.current !== epoch) return;
    setInputs((current) => mergeInputs(current, next));
  }, [chatId]);

  const refreshChat = useCallback(async (epoch: number) => {
    if (!liveRef.current) return;
    const readToken = beginChatRead();
    const next = await chatApi.getChat(chatId);
    if (!liveRef.current || pageEpochRef.current !== epoch) return;
    applyChat(next, readToken);
  }, [chatId, applyChat, beginChatRead]);

  const scheduleRefresh = useCallback(
    (record: ChatRecord, epoch: number) => {
      if (!liveRef.current) return;
      if (
        record.kind === 'chat.renamed' ||
        record.kind === 'chat.metadata_updated' ||
        record.kind === 'chat.pinned' ||
        record.kind === 'chat.unpinned' ||
        record.kind === 'chat.role_switched' ||
        record.kind === 'chat.context_boundary' ||
        record.kind === 'chat.compacted' ||
        record.kind === 'chat.todo_updated' ||
        record.kind === 'chat.agent_note' ||
        record.kind === 'directory.changed' ||
        record.kind === 'directory.reconciled' ||
        record.kind === 'queue.paused' ||
        record.kind === 'queue.resumed' ||
        record.kind === 'stop.result' ||
        record.kind === 'terminal' ||
        record.kind.startsWith('input.') ||
        record.kind === 'approval'
      ) {
        if (
          record.kind !== 'chat.role_switched' &&
          record.kind !== 'chat.metadata_updated' &&
          record.kind !== 'chat.compacted' &&
          record.kind !== 'chat.pinned' &&
          record.kind !== 'chat.unpinned' &&
          record.kind !== 'chat.todo_updated' &&
          record.kind !== 'chat.agent_note'
        ) {
          // A batch may mix input/control records with a later role event; keep
          // the input refresh required by the earlier record instead of letting
          // the last record decide for the whole batch. A context boundary can
          // also fill the failed input's executionId, so it refreshes inputs.
          refreshInputsPendingRef.current = true;
        }
        if (refreshTimerRef.current !== null) clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = setTimeout(() => {
          refreshTimerRef.current = null;
          if (!liveRef.current || pageEpochRef.current !== epoch) return;
          const refreshInputsRequired = refreshInputsPendingRef.current;
          refreshInputsPendingRef.current = false;
          void refreshChat(epoch).catch(() => undefined);
          if (refreshInputsRequired) {
            void refreshInputs(epoch).catch(() => undefined);
          }
        }, 100);
      }
    },
    [refreshChat, refreshInputs]
  );

  const scheduleAuthorityReadback = useCallback(
    (records: readonly ChatRecord[], afterSequence: number, epoch: number) => {
      if (!liveRef.current) return;
      for (const record of records) {
        if (
          record.sequence > afterSequence &&
          (record.kind === 'directory.changed' ||
            record.kind === 'directory.reconciled' ||
            record.kind === 'chat.role_switched' ||
            record.kind === 'chat.context_boundary')
        ) {
          scheduleRefresh(record, epoch);
          return;
        }
      }
    },
    [scheduleRefresh]
  );

  const refresh = useCallback(async () => {
    if (!liveRef.current) return;
    const readToken = beginChatRead();
    const epoch = pageEpochRef.current;
    const previousCursor = cursorRef.current;
    const signal = pageControllerRef.current?.signal;
    try {
      const [nextChat, nextInputs, nextRecords] = await Promise.all([
        chatApi.getChat(chatId),
        listAllInputs(chatId, signal),
        listAllRecords(chatId, signal)
      ]);
      if (!liveRef.current || pageEpochRef.current !== epoch) return;
      applyChat(nextChat, readToken);
      setInputs((current) => mergeInputs(current, nextInputs));
      setRecords((current) => mergeRecords(current, nextRecords));
      cursorRef.current = Math.max(cursorRef.current, nextRecords.at(-1)?.sequence ?? 0);
      scheduleAuthorityReadback(nextRecords, previousCursor, epoch);
      setError(null);
    } catch (loadError) {
      if (!liveRef.current || pageEpochRef.current !== epoch) return;
      setError(loadError instanceof Error ? loadError.message : String(loadError));
    }
  }, [chatId, applyChat, beginChatRead, scheduleAuthorityReadback]);

  useEffect(() => {
    const controller = new AbortController();
    pageControllerRef.current = controller;
    liveRef.current = true;
    const epoch = ++pageEpochRef.current;
    return () => {
      liveRef.current = false;
      controller.abort();
      if (pageControllerRef.current === controller) pageControllerRef.current = null;
      if (pageEpochRef.current === epoch) pageEpochRef.current += 1;
      refreshInputsPendingRef.current = false;
    };
  }, [chatId]);

  useEffect(() => {
    lastAppliedChatReadRef.current = chatReadSeqRef.current;
    chatRef.current = initialChat;
    setChat(initialChat);
    chatRevisionRef.current = initialChat.revision;
    chatUpdatedAtRef.current = initialChat.updatedAt;
    setInputs([]);
    setRecords([]);
    setLoading(true);
    setError(null);
    setStreamState('loading');
    cursorRef.current = 0;
    refreshInputsPendingRef.current = false;
  }, [chatId]);

  useEffect(() => {
    if (initialChat.chatId !== chatId) return;
    if (initialChat.revision < chatRevisionRef.current) return;
    if (
      initialChat.revision === chatRevisionRef.current &&
      initialChat.updatedAt < chatUpdatedAtRef.current
    ) {
      return;
    }
    chatRevisionRef.current = initialChat.revision;
    chatUpdatedAtRef.current = initialChat.updatedAt;
    chatRef.current = initialChat;
    setChat(initialChat);
  }, [chatId, initialChat]);

  useEffect(() => {
    let closed = false;
    let controller: AbortController | null = null;
    const lifecycle = new AbortController();

    const append = (incoming: readonly ChatRecord[]) => {
      if (closed || incoming.length === 0) return;
      const epoch = pageEpochRef.current;
      const nextCursor = Math.max(cursorRef.current, ...incoming.map((record) => record.sequence));
      cursorRef.current = nextCursor;
      setRecords((current) => mergeRecords(current, incoming));
      for (const record of incoming) scheduleRefresh(record, epoch);
    };

    const fill = async (after: number) => {
      let cursor = after;
      for (;;) {
        if (closed) return cursor;
        const result = await chatApi.getRecords(chatId, cursor, 200, lifecycle.signal);
        if (closed) return cursor;
        append(result.records);
        const next = Math.max(cursor, result.nextSequence);
        if (!result.hasMore) return next;
        if (next <= cursor) throw new Error('记录补缺分页没有前进。');
        cursor = next;
      }
    };

    const read = async (response: Response) => {
      if (!response.body) throw new Error('SSE 没有可读流。');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        for (;;) {
          if (closed) return;
          const step = await reader.read();
          if (step.done) return;
          if (closed) return;
          buffer += decoder.decode(step.value, { stream: true });
          const parsed = parseSseFrames(buffer);
          buffer = parsed.rest;
          for (const frame of parsed.frames) {
            if (!frame.data) continue;
            if (frame.data.sequence <= cursorRef.current) continue;
            if (frame.data.sequence > cursorRef.current + 1) {
              await fill(cursorRef.current);
              if (closed) return;
              if (frame.data.sequence > cursorRef.current + 1) {
                throw new Error('SSE 记录仍有缺项。');
              }
              if (frame.data.sequence <= cursorRef.current) continue;
            }
            append([frame.data]);
          }
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    };

    const connect = async () => {
      const epoch = pageEpochRef.current;
      const readToken = beginChatRead();
      try {
        const loaded = await Promise.all([
          chatApi.getChat(chatId),
          listAllInputs(chatId, lifecycle.signal),
          listAllRecords(chatId, lifecycle.signal)
        ]);
        if (closed || !liveRef.current || pageEpochRef.current !== epoch) return;
        const [nextChat, nextInputs, nextRecords] = loaded;
        applyChat(nextChat, readToken);
        setInputs((current) => mergeInputs(current, nextInputs));
        setRecords((current) => mergeRecords(current, nextRecords));
        const previousCursor = cursorRef.current;
        cursorRef.current = Math.max(cursorRef.current, nextRecords.at(-1)?.sequence ?? 0);
        scheduleAuthorityReadback(nextRecords, previousCursor, epoch);
        setLoading(false);
        setError(null);
        setStreamState('live');

        while (!closed) {
          controller = new AbortController();
          try {
            const cursor = cursorRef.current;
            const response = await fetch(
              `/api/chats/${chatId}/events?after=${cursor}`,
              {
                headers: cursor > 0 ? { 'last-event-id': String(cursor) } : undefined,
                signal: controller.signal
              }
            );
            if (!response.ok) throw new Error(`SSE 连接失败（${response.status}）。`);
            setStreamState('live');
            try {
              await read(response);
            } finally {
              controller.abort();
            }
            if (closed) return;
            setStreamState('reconnecting');
          } catch (streamError) {
            if (closed) return;
            if ((streamError as { name?: string }).name === 'AbortError') return;
            setStreamState('reconnecting');
          } finally {
            controller = null;
          }
          if (closed) return;
          await delay(800);
          if (closed) return;
          try {
            await fill(cursorRef.current);
            setStreamState('live');
          } catch {
            setStreamState('reconnecting');
          }
        }
      } catch (loadError) {
        if (closed || !liveRef.current || pageEpochRef.current !== epoch) return;
        setLoading(false);
        setStreamState('error');
        setError(loadError instanceof Error ? loadError.message : String(loadError));
      }
    };

    void connect();
    return () => {
      closed = true;
      controller?.abort();
      lifecycle.abort();
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
      refreshInputsPendingRef.current = false;
    };
  }, [chatId, applyChat, beginChatRead, scheduleRefresh, scheduleAuthorityReadback, generation]);

  const retry = useCallback(() => {
    setError(null);
    setLoading(true);
    setStreamState('loading');
    setGeneration((current) => current + 1);
  }, []);

  return { chat, inputs, records, loading, error, streamState, refresh, retry, applyAuthoritativeChat };
}
