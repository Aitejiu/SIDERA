declare module 'semver' {
  interface SemVer {
    readonly version: string;
    readonly major: number;
    readonly minor: number;
    readonly patch: number;
  }
  function valid(version: string | null | undefined): string | null;
  function valid(version: string | null | undefined, optionsOrLoose?: boolean | Record<string, unknown>): string | null;
  function coerce(version: string | number | null | undefined): SemVer | null;
  function satisfies(
    version: string | null | undefined,
    range: string | null | undefined,
    optionsOrLoose?: boolean | Record<string, unknown>
  ): boolean;
  function gt(left: string | SemVer, right: string | SemVer): boolean;
  function gte(left: string | SemVer, right: string | SemVer): boolean;
  function lt(left: string | SemVer, right: string | SemVer): boolean;
  function lte(left: string | SemVer, right: string | SemVer): boolean;
  function eq(left: string | SemVer, right: string | SemVer): boolean;
  function compare(left: string | SemVer, right: string | SemVer): number;
  function rcompare(left: string | SemVer, right: string | SemVer): number;
  function parse(version: string | null | undefined): SemVer | null;
  const defaultExport: {
    valid: typeof valid;
    coerce: typeof coerce;
    satisfies: typeof satisfies;
    gt: typeof gt;
    gte: typeof gte;
    lt: typeof lt;
    lte: typeof lte;
    eq: typeof eq;
    compare: typeof compare;
    rcompare: typeof rcompare;
    parse: typeof parse;
  };
  export default defaultExport;
}
