/**
 * A STATEFUL fake of the live Supabase backend for SupabaseDataProvider tests.
 *
 * Reads come from an in-memory table map (so a re-read sees whatever the fake "database"
 * now holds), every executed read is logged (table + `.eq` filters), and the RPCs that
 * matter mutate the tables the way the REAL functions do — in particular `lock_grades`
 * flips `exam_cycles.status` and touches `grades` rows only if they exist (there are none
 * in this fixture, exactly like production), so a lock that is only stored in `grades`
 * would be lost, and one stored in `status` survives.
 *
 * Every RPC call is recorded in `calls`, so a test can assert what was (and wasn't) sent.
 */
import { vi } from "vitest";
import { SupabaseDataProvider } from "@/lib/data/supabase-provider";
import { makeSupabaseReadClient, type MockDb, type QueryLogEntry } from "./mock-supabase-read";
import { USER } from "./multi-cycle-db";

export interface RpcCall {
  name: string;
  args: Record<string, unknown>;
}

export interface LiveFake {
  db: MockDb;
  calls: RpcCall[];
  /** Every executed read since the last `clearLog()`. */
  log: QueryLogEntry[];
  clearLog(): void;
  /** Make the named RPC fail with this message. */
  failRpc(name: string, message: string): void;
  /** Make every read of this table reject (a failed network read), until `mend()`. */
  breakTable(table: string): void;
  mend(): void;
  client: unknown;
}

export interface LiveFakeOptions {
  /** The signed-in user's membership role (default "lead_admin"). */
  role?: string;
}

export function makeLiveFake(db: MockDb, opts: LiveFakeOptions = {}): LiveFake {
  const calls: RpcCall[] = [];
  const log: QueryLogEntry[] = [];
  const failing = new Map<string, string>();
  const broken = new Set<string>();
  let seq = 0;

  db.memberships = [{ user_id: USER, role: opts.role ?? "lead_admin", role_id: null, cycle_id: null }];

  const reads = makeSupabaseReadClient(db, { log });
  const rows = (t: string) => (db[t] ??= []);
  const cycleOf = (id: unknown) => rows("exam_cycles").find((c) => c.id === id);

  const removeCycleData = (cycleId: string, includeCycle: boolean): number => {
    let n = 0;
    const del = (table: string) => {
      const before = rows(table).length;
      db[table] = rows(table).filter((r) => r.cycle_id !== cycleId);
      n += before - db[table]!.length;
    };
    for (const t of ["responses", "sittings", "items", "participants", "assessments", "cohort_exclusions", "clean_exclusions"]) del(t);
    if (includeCycle) {
      const before = rows("exam_cycles").length;
      db.exam_cycles = rows("exam_cycles").filter((c) => c.id !== cycleId);
      n += before - db.exam_cycles.length;
    }
    return n;
  };

  const client = {
    from: (table: string) => {
      if (!broken.has(table)) return reads.from(table);
      // A failing read: awaiting it rejects, like a dropped connection.
      const failed: Record<string, unknown> = {};
      for (const m of ["select", "eq", "in", "order", "range", "limit", "maybeSingle"]) failed[m] = () => failed;
      failed.then = (_ok: unknown, bad?: (e: unknown) => unknown) => Promise.reject(new Error(`network: ${table} unreachable`)).catch(bad);
      return failed;
    },
    auth: {
      getUser: () => Promise.resolve({ data: { user: { id: USER, email: "tester@example.test", user_metadata: {} } }, error: null }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
    },
    rpc: async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      const fail = failing.get(name);
      if (fail) return { data: null, error: { message: fail } };
      switch (name) {
        case "create_exam_year": {
          const found = rows("exam_years").find((y) => y.name === args.p_name && y.test_centre_id === args.p_test_centre_id);
          if (found) return { data: found, error: null };
          const y = { id: `year-new-${++seq}`, name: args.p_name, region: args.p_region, test_centre_id: args.p_test_centre_id };
          rows("exam_years").push(y);
          return { data: y, error: null };
        }
        case "create_cycle_with_assessments": {
          const id = `cycle-new-${++seq}`;
          const t = new Date(Date.parse("2026-06-01T00:00:00Z") + seq * 60_000).toISOString();
          rows("exam_cycles").push({
            id, name: args.p_name, status: "draft", region: args.p_region, year_id: args.p_year_id,
            sitting: args.p_sitting, sitting_date: args.p_sitting_date, created_by: USER, created_at: t, updated_at: t,
          });
          return { data: id, error: null };
        }
        // The real lock_grades: updates `grades` rows (none here) and sets the cycle status.
        case "lock_grades": {
          const c = cycleOf(args.p_cycle);
          if (c) c.status = "locked";
          return { data: null, error: null };
        }
        case "unlock_grades": {
          const c = cycleOf(args.p_cycle);
          if (c) c.status = "graded";
          return { data: null, error: null };
        }
        case "delete_sitting":
        case "delete_cycle":
          return { data: removeCycleData(String(args.p_cycle), true), error: null };
        case "clear_sitting_data": {
          const n = removeCycleData(String(args.p_cycle), false);
          const c = cycleOf(args.p_cycle);
          if (c) c.status = "draft";
          return { data: n, error: null };
        }
        // 0051 — the real RPC de-duplicates, refuses an empty list and returns the year row.
        case "set_year_expected_periods": {
          const y = rows("exam_years").find((r) => r.id === args.p_year_id);
          if (!y) return { data: null, error: { message: "exam year not found" } };
          const list = [...new Set((args.p_periods as string[]) ?? [])];
          if (list.length < 1) return { data: null, error: { message: "a year must expect at least one period" } };
          y.expected_periods = list;
          return { data: y, error: null };
        }
        // The real save_grade_scheme: upsert on (cycle_id, scope) — method + bands.
        // (The server-side `boundary_change` audit row is out of scope for this fake;
        // tests assert on the recorded call instead.)
        case "save_grade_scheme": {
          const existing = rows("grade_schemes").find((r) => r.cycle_id === args.p_cycle && r.scope === args.p_scope);
          if (existing) Object.assign(existing, { method: args.p_method, bands: args.p_bands });
          else rows("grade_schemes").push({ cycle_id: args.p_cycle, scope: args.p_scope, method: args.p_method, bands: args.p_bands });
          return { data: null, error: null };
        }
        // 0008/0052 — the real RPCs write ONLY the manual (incident_id null) row of the
        // `alterations` table; the base is derived LIVE (MCQ + incident alterations), never
        // from a stored score. `_bounded` additionally enforces the ±5 cap.
        case "adjust_participant_mark":
        case "adjust_participant_mark_bounded": {
          const pid = String(args.p_participant);
          const aid = String(args.p_assessment);
          const itemIds = new Set(rows("items").filter((i) => i.assessment_id === aid && i.status !== "excluded").map((i) => i.id));
          const mcq = rows("responses")
            .filter((r) => r.participant_id === pid && itemIds.has(r.item_id as string))
            .reduce((n, r) => n + Number(r.answer_score), 0);
          const incident = rows("alterations")
            .filter((a) => a.incident_id != null && a.participant_id === pid && a.assessment_id === aid)
            .reduce((n, a) => n + Number(a.marks), 0);
          const delta = Number(args.p_new_mark) - (mcq + incident);
          if (name === "adjust_participant_mark_bounded" && Math.abs(delta) > 5) {
            return { data: null, error: { message: "mark adjustment exceeds the allowed ±5 marks" } };
          }
          db.alterations = rows("alterations").filter(
            (a) => !(a.incident_id == null && a.participant_id === pid && a.assessment_id === aid && a.cycle_id === args.p_cycle),
          );
          if (delta === 0) return { data: null, error: null };
          const id = `alt-${++seq}`;
          db.alterations.push({
            id, cycle_id: args.p_cycle, incident_id: null, apply_to: "student", participant_id: pid, assessment_id: aid,
            marks: delta, reason: String(args.p_reason).trim(), decided_by: USER, decided_at: "2026-02-01T10:00:00.000Z",
          });
          return { data: id, error: null };
        }
        case "remove_mark_adjustment": {
          db.alterations = rows("alterations").filter(
            (a) => !(a.incident_id == null && a.participant_id === args.p_participant && a.assessment_id === args.p_assessment && a.cycle_id === args.p_cycle),
          );
          return { data: null, error: null };
        }
        case "list_members":
          return { data: [], error: null };
        default:
          return { data: null, error: null };
      }
    },
  };

  return {
    db,
    calls,
    log,
    clearLog: () => void (log.length = 0),
    failRpc: (name, message) => void failing.set(name, message),
    breakTable: (table) => void broken.add(table),
    mend: () => void broken.clear(),
    client,
  };
}

/** A provider over the fake, fully past its initial (light) load. */
export async function liveProvider(db: MockDb, opts?: LiveFakeOptions) {
  const fake = makeLiveFake(db, opts);
  const provider = new SupabaseDataProvider(fake.client as never);
  await vi.waitFor(() => {
    const s = provider.getAccessStatus();
    if (s !== "ok" && s !== "no-cycle") throw new Error(`provider still ${s}`);
  });
  return { provider, fake };
}
