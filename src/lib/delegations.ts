// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Funded delegation, per validator: what of a validator's stake is its own
// and what is delegated to it.
//
// `getvalidator` carries only the operator's bond (`own_stake_sat`). Delegated
// stake lives in the delegation book, one position per delegation, and
// consensus adds the ACTIVATED part of it to the validator's weight: the duty
// roster weighs `own + activated delegated`, and the stake caps and the
// inactivity leak then act on that combined figure. `effective_stake_sat` is
// the result. So a validator's row needs three numbers to be read correctly:
// own, delegated, and the weight consensus carries.
//
// READ PATH. The edge walks `getfundeddelegation` once per epoch and cache
// period (functions/g4/delegations.js) and serves it in pages; this module
// pages through it and totals per validator. Nothing here is estimated: every
// figure is a sum of the node's own per-position fields.

/** One position as functions/g4/delegations.js serves it. */
export interface DelegationPosition {
  position: number;
  delegator: number;
  validator: number;
  owner_pubkey_hash: string;
  principal_sat: string;
  activated_sat: string;
  requested_epoch: number;
  deactivate_epoch: number | null;
  inactive_since: number | null;
  withdrawable_epoch: number | null;
  withdrawn: boolean;
  mature: boolean;
}

/**
 * Where a position is in its life, from the node's own fields only.
 *
 *   activating   — requested, not yet fully activated (warm-up)
 *   active       — fully activated: all of it counts toward the validator
 *   leaving      — undelegated (deactivate epoch set), cooling down
 *   withdrawable — cooled down and past its withdrawal delay, not withdrawn
 *   withdrawn    — principal returned to the delegator; history only
 */
export type DelegationStatus = "activating" | "active" | "leaving" | "withdrawable" | "withdrawn";

export function delegationStatus(p: DelegationPosition): DelegationStatus {
  if (p.withdrawn) return "withdrawn";
  if (p.deactivate_epoch !== null) return p.mature ? "withdrawable" : "leaving";
  return BigInt(p.activated_sat) >= BigInt(p.principal_sat) ? "active" : "activating";
}

export interface ValidatorDelegations {
  index: number;
  /** Activated delegated stake: what consensus adds to the validator's own bond. */
  activeSat: bigint;
  /** Principal of live positions not yet activated (warm-up). */
  activatingSat: bigint;
  /** Principal of undelegated positions not yet withdrawn, beyond what is still activated. */
  leavingSat: bigint;
  /** Positions not withdrawn, oldest first. */
  positions: DelegationPosition[];
  /** Positions already withdrawn (history). */
  withdrawn: number;
}

export interface DelegationBook {
  epoch: number;
  byValidator: Map<number, ValidatorDelegations>;
  /** Every position read, withdrawn ones included, by position. */
  positions: DelegationPosition[];
  activeSat: bigint;
  activatingSat: bigint;
  leavingSat: bigint;
  /** Principal of positions already withdrawn (returned to their delegators). */
  withdrawnSat: bigint;
  /** Positions not withdrawn. */
  live: number;
  /**
   * Positions the edge could not read, after re-reading their pages. When not
   * empty every total above is a LOWER BOUND and must be shown as one.
   */
  unread: number[];
  /** First position NOT read: the walk covered [0, readTo). */
  readTo: number;
  source: string;
  generatedAt: number;
  cached: boolean;
}

/** Totals per validator from the positions. Pure; exported for tests. */
export function bookFrom(
  positions: DelegationPosition[],
  meta: { epoch: number; unread: number[]; readTo: number; source: string; generatedAt: number; cached: boolean },
): DelegationBook {
  const sorted = [...positions].sort((a, b) => a.position - b.position);
  const byValidator = new Map<number, ValidatorDelegations>();
  let activeSat = 0n, activatingSat = 0n, leavingSat = 0n, withdrawnSat = 0n, live = 0;
  for (const p of sorted) {
    const cur = byValidator.get(p.validator) ??
      { index: p.validator, activeSat: 0n, activatingSat: 0n, leavingSat: 0n, positions: [], withdrawn: 0 };
    const status = delegationStatus(p);
    if (status === "withdrawn") {
      cur.withdrawn += 1;
      withdrawnSat += BigInt(p.principal_sat);
    } else {
      const principal = BigInt(p.principal_sat), activated = BigInt(p.activated_sat);
      const rest = principal > activated ? principal - activated : 0n;
      cur.activeSat += activated;
      activeSat += activated;
      if (status === "activating") { cur.activatingSat += rest; activatingSat += rest; }
      else { cur.leavingSat += rest; leavingSat += rest; }
      cur.positions.push(p);
      live += 1;
    }
    byValidator.set(p.validator, cur);
  }
  return { ...meta, byValidator, positions: sorted, activeSat, activatingSat, leavingSat, withdrawnSat, live };
}

/** Activated delegated stake behind one validator; 0 when it has none or the book is not read. */
export function delegatedActive(book: DelegationBook | null, index: number): bigint {
  return book?.byValidator.get(index)?.activeSat ?? 0n;
}

interface PageBody {
  epoch: number;
  from: number;
  to: number;
  positions: DelegationPosition[];
  unread: { position: number; error: string }[];
  next: number | null;
  source: string;
  generated_at: number;
  error?: string;
}

const ENDPOINT = "/g4/delegations";
/** 20 positions a page: 2,000 positions before this stops on its own. */
const MAX_PAGES = 100;
/** Extra reads of a page that came back with unread positions (it is not cached). */
const UNREAD_RETRIES = 2;
/** The book ends after this many consecutive pages with no position (pruned runs). */
const EMPTY_PAGES_TO_END = 2;
/** Waits for a busy edge (503/429 with Retry-After) per page, each at most 5 s. */
const RETRIES = 3;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchPage(from: number): Promise<{ body: PageBody; cached: boolean }> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${ENDPOINT}?from=${from}`, { headers: { accept: "application/json" } });
    if ((res.status === 503 || res.status === 429) && attempt < RETRIES) {
      const after = Number(res.headers.get("retry-after") || "1");
      await sleep(Math.min(5, Math.max(1, Number.isFinite(after) ? after : 1)) * 1000);
      continue;
    }
    let body: PageBody;
    try {
      body = await res.json();
    } catch {
      throw new Error(`delegation endpoint returned a non-JSON body (HTTP ${res.status})`);
    }
    if (!res.ok || body.error) throw new Error(body.error ?? `delegation endpoint failed (HTTP ${res.status})`);
    return { body, cached: res.headers.get("x-bloch-cache") === "hit" };
  }
}

/**
 * The whole book. Pages are read in sequence (each is a walk on the upstreams
 * on a cache miss) until two consecutive pages hold no position: a pruned
 * position answers like a missing one, so one empty page is not the end.
 */
export async function fetchDelegations(): Promise<DelegationBook> {
  const positions: DelegationPosition[] = [];
  const unread: number[] = [];
  let from = 0, epoch = 0, source = "", generatedAt = 0, cached = true, readTo = 0, empty = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    let { body, cached: hit } = await fetchPage(from);
    // A page with unread positions is served uncached: read it again before
    // accepting a gap, since a gap makes every total a lower bound.
    for (let again = 0; again < UNREAD_RETRIES && body.unread.length > 0; again++) {
      await sleep(1500);
      ({ body, cached: hit } = await fetchPage(from));
    }
    if (page === 0) { epoch = body.epoch; source = body.source; generatedAt = body.generated_at; }
    cached = cached && hit;
    positions.push(...body.positions);
    unread.push(...body.unread.map((u) => u.position));
    readTo = body.to;
    empty = body.positions.length === 0 && body.unread.length === 0 ? empty + 1 : 0;
    if (empty >= EMPTY_PAGES_TO_END || body.next === null) break;
    from = body.next;
  }
  return bookFrom(positions, { epoch, unread, readTo, source, generatedAt, cached });
}
