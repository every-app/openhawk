import type { FoldCommand } from "../../fold/fold.ts";
import type {
  FoldBlock,
  FoldEvent,
  FoldPage,
  ProjectRows,
  PropertyOps,
} from "../../fold/page.ts";
import type { PropertyTypeNote } from "../../property-types/notes.ts";
import type { Position } from "../storage/basin-page.ts";

const DAY = 24 * 60 * 60 * 1000;
const HOUR = DAY / 24;

const GENERATED_PROJECTS = [1, 2, 3, 4] as const;
const DELETING_PROJECT = 3;
const RETIRED_PROJECT = 5;
const MISSING_PROJECT = 6;
const TEST_ACTOR = "test-actor";

const ALIASES = [
  "ann",
  "bob",
  "cy",
  "dee",
  "eve",
  "fay",
  "gus",
  String.raw`é"\日`,
  TEST_ACTOR,
];
const SESSIONS = ["s1", "s2", "s3", "s4", "s5"];
const TYPES = ["org", "team", "plan", "site", "app", "zone", "é"];
const GROUP_KEYS = ["k1", "k2", "k3"];
const REFS = ["chunk-1", "chunk-2", "chunk-3", "chunk-none"];
const KEYS = [
  "plan",
  "name",
  "",
  "$browser",
  "$current_url",
  "$creator_event_uuid",
  'é"',
  "__proto__",
  "deep",
];
const VALUES = [
  null,
  true,
  false,
  0,
  1,
  -1.5,
  1e21,
  1e-7,
  "",
  "a",
  '日本"\\',
  [],
  {},
  [1, "a", null],
  { deep: { list: [1, 2] } },
  { deep: { list: [1, 3] } },
];
const PROPERTY_TYPES = ["Boolean", "DateTime", "Numeric", "String"] as const;
const EVENTS = [
  "$pageview",
  "$identify",
  "$create_alias",
  "$merge_dangerously",
  "$set",
  "click",
];

const iso = (time: number) => new Date(time).toISOString();

const mulberry = (seed: number) => {
  let state = seed;
  return () => {
    state = (state + 0x6d_2b_79_f5) % 0x1_00_00_00_00;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 0x1_00_00_00_00;
  };
};

export const statementsForProjects = (now: number): readonly string[] => [
  ...GENERATED_PROJECTS.map(
    (
      id,
    ) => `insert into projects (token, name, event_retention_days, replay_retention_days, deleting_at)
      values ('phc_${id}', 'Project ${id}', 30, ${id * 10},
        ${id === DELETING_PROJECT ? `'${new Date(now - DAY).toISOString()}'` : "null"})`,
  ),
  ...GENERATED_PROJECTS.flatMap((id) =>
    ["chunk-1", "chunk-2", "chunk-3"].map(
      (ref, index) => `insert into error_tracking_symbol_sets
        (project_id, ref, storage_key, last_used, created_at) values (${id}, '${ref}', 'key',
          ${index === 0 ? "null" : `'${new Date(now - (20 + index * 10) * DAY).toISOString()}'`},
          '${new Date(now - 90 * DAY).toISOString()}')`,
    ),
  ),
  `insert into basin_retention (project_id, deleted_at)
    values (${RETIRED_PROJECT}, '${new Date(now - 60 * DAY).toISOString()}')`,
  "delete from basin_receipt_window",
  `insert into basin_receipt_window (id, current_slot, rotated_at)
    values (1, 0, '${new Date(now - DAY).toISOString()}')`,
];

export type Step =
  | { readonly kind: "page"; readonly page: FoldPage }
  | { readonly kind: "command"; readonly command: FoldCommand }
  | { readonly kind: "statement"; readonly statement: string };

export const foldSteps = (seed: number, now: number) => {
  const random = mulberry(seed);
  const chance = (share: number) => random() < share;
  const below = (limit: number) => Math.floor(random() * limit);
  const pick = <Item>(items: readonly Item[]): Item => {
    const item = items[below(items.length)];
    if (item === undefined) {
      throw new Error("Nothing to pick");
    }
    return item;
  };
  const some = <Item>(items: readonly Item[], most: number) =>
    Array.from({ length: below(most + 1) }, () => pick(items));
  const uuid = (kind: string, count: number) =>
    `0193f6d2-7c1e-7000-${kind}-${String(below(count)).padStart(12, "0")}`;
  const happened = () =>
    iso(now - (10 + below(40)) * DAY + (1 + below(3)) * HOUR + below(3) * 1799);
  const received = () =>
    iso(now + (chance(0.5) ? -5 : 5) * DAY + below(4) * 30_000 + below(2));

  const propertiesOf = (most: number) =>
    Object.fromEntries(some(KEYS, most).map((key) => [key, pick(VALUES)]));
  const bulk = () => ({
    [`bulk-${below(3)}`]: pick(["x", "é", "日"]).repeat(
      150_000 + below(250_000),
    ),
  });
  const opsOf = (large: boolean): PropertyOps => ({
    set: { ...propertiesOf(3), ...(large && chance(0.5) ? bulk() : {}) },
    set_once: { ...propertiesOf(3), ...(large && chance(0.3) ? bulk() : {}) },
    unset: some(KEYS, 2),
  });

  const issueOf = () => ({
    fingerprint: `print-${below(4)}`,
    issue_name: chance(0.7) ? `Error ${below(3)}` : undefined,
    issue_description: chance(0.7) ? `Broke ${below(3)}` : undefined,
    severity: pick(["error", "warning", null]),
    chunk_refs: some(REFS, 3),
  });
  const identified = (large: boolean) => {
    const type = pick(TYPES);
    return {
      group_types: [type],
      group_type: type,
      group_key: pick(GROUP_KEYS),
      group_set: { ...propertiesOf(3), ...(large ? bulk() : {}) },
    };
  };
  const mergeOf = (actor: string) => {
    const source = pick(ALIASES);
    return source === actor
      ? {}
      : { merge_source: source, allow_identified: chance(0.4) };
  };
  const eventOf = (
    pos: number,
    broken: boolean,
    large: boolean,
  ): Omit<FoldEvent, "again"> => {
    const actor = pick(ALIASES);
    const issue = chance(0.2);
    const group = !issue && chance(0.2);
    const merge = !issue && !group && chance(0.3) ? mergeOf(actor) : {};
    const plainEvent = group ? "$groupidentify" : pick(EVENTS);
    const makesPerson = "merge_source" in merge || chance(0.8);
    const ts = happened();
    return {
      pos,
      uuid: uuid("8000", chance(0.5) ? 25 : 1000),
      event: issue ? "$exception" : plainEvent,
      distinct_id: actor,
      ts,
      utc_day: Math.floor(Date.parse(ts) / DAY),
      received_at: received(),
      projectable: !(broken && chance(0.3)),
      ...merge,
      ...(makesPerson && {
        makes_person: true,
        ops: chance(0.3) ? null : opsOf(large),
      }),
      ...(issue && issueOf()),
      ...(group && identified(large)),
      ...(!issue && !group && chance(0.2) && { group_types: some(TYPES, 3) }),
    };
  };
  const blockOf = (pos: number, broken: boolean): FoldBlock => {
    const head = {
      pos,
      distinct_id: pick(ALIASES),
      received_at: received(),
    };
    if (broken && chance(0.3)) {
      return { ...head, decoded: false, session_id: pick(SESSIONS) };
    }
    const id = uuid("9000", 60);
    return {
      ...head,
      decoded: true,
      session_id: pick(SESSIONS),
      uuid: id,
      object_key: `blocks/${id}`,
      first_url: chance(0.5) ? "https://shop.test/é" : null,
      size: below(99_999),
      snapshot_source: "web",
      snapshot_library: "web",
      clock_error_minutes: pick([0, 0, 1, 2, 3, 420]),
      snapshots: Array.from({ length: 1 + below(4) }, () => {
        const [start, end] = [happened(), happened()].toSorted();
        const snapshot = uuid("a000", 60);
        return {
          uuid: snapshot,
          start_time: start ?? "",
          device_time: `2026-12-07T12:00:${snapshot.slice(-2)}.000Z`,
          session_first: start ?? "",
          session_last: end ?? "",
          click_count: below(9),
          keypress_count: below(9),
          mouse_activity_count: below(9),
          console_log_count: below(9),
          console_warn_count: below(9),
          console_error_count: below(9),
          active_milliseconds: below(9999),
          event_count: below(99),
        };
      }),
    };
  };
  const projectOf = (id: number, broken: boolean, large: boolean) => {
    const captured = new Map<string, FoldEvent>();
    const lists = [0, 1, 2].map(() =>
      some(KEYS, 3).map((name): PropertyTypeNote => [
        name,
        pick(PROPERTY_TYPES),
      ]),
    );
    const events = chance(0.1) ? 60 : 12;
    for (let pos = 0; pos < below(events) + 1; pos += 1) {
      const event = eventOf(captured.size, broken, large);
      const sent = `${event.uuid} ${event.event}`;
      const key = `${sent} ${event.utc_day}`;
      if (!captured.has(key)) {
        const again = [...captured.keys()].some((other) =>
          other.startsWith(`${sent} `),
        );
        captured.set(key, {
          ...event,
          ...(again && { again }),
          property_types: pick(lists),
        });
      }
    }
    const blocks = chance(0.5)
      ? Array.from({ length: below(6) }, (_item, pos) => blockOf(pos, broken))
      : [];
    const rows: ProjectRows = {
      id,
      rows: captured.size + blocks.length,
      captured: [...captured.values()],
      blocks,
      cleanup: chance(0.15) ? [...new Set(some(SESSIONS, 2))] : [],
    };
    return rows;
  };

  let cursor: Position | null = null;
  let offset = 0;
  let last: FoldPage["projects"] = [];
  const pageOf = (
    projects: FoldPage["projects"],
    expected: Position | null,
    aside: boolean,
  ): FoldPage => {
    offset += 1;
    return {
      cursor: 1,
      expected,
      next: { table: "t", parent: "1", child: null, offset },
      test_id: TEST_ACTOR,
      projects,
      ...(aside && {
        set_aside: { span: chance(0.5) ? null : { from: 1, to: offset } },
      }),
    };
  };
  const nextPage = (): Step => {
    const broken = chance(0.12);
    const ids = [
      ...GENERATED_PROJECTS.filter(() => chance(0.5)),
      ...(chance(0.1) ? [RETIRED_PROJECT] : []),
      ...(broken && chance(0.3) ? [MISSING_PROJECT] : []),
    ];
    const large = chance(0.05);
    const aside = chance(broken ? 0.8 : 0.05);
    const projects = chance(0.1)
      ? last.filter((project) => aside || !("error" in project))
      : ids.map((id) =>
          aside && chance(0.1)
            ? {
                id,
                rows: 3,
                error: "Unreadable é",
                blocks: [0, 1, 2].map((pos) => blockOf(pos, broken)),
                cleanup: some(SESSIONS, 2),
              }
            : projectOf(id, broken, large),
        );
    last = projects;
    if (chance(0.05)) {
      return {
        kind: "page",
        page: pageOf(
          projects,
          pick([null, { table: "t", parent: "9", child: null, offset: 0 }]),
          aside,
        ),
      };
    }
    return { kind: "page", page: pageOf(projects, cursor, aside) };
  };

  const commandOf = (): FoldCommand => {
    const projectId = pick([...GENERATED_PROJECTS, 1, 2, MISSING_PROJECT]);
    const sessionIds = some(SESSIONS, 3);
    const deletePersons = (): FoldCommand => ({
      _tag: "DeletePersons",
      projectId,
      target: { distinctIds: [...some(ALIASES, 2), pick(["ghost", "ann"])] },
      flags: {
        deleteEvents: chance(0.5),
        deleteRecordings: chance(0.5),
        keepPerson: chance(0.4),
      },
    });
    if (chance(0.5)) {
      return deletePersons();
    }
    return pick<() => FoldCommand>([
      () => ({ _tag: "DeleteRecordings", projectId, sessionIds }),
      () => ({
        _tag: "ExpireRecordings",
        projectId,
        sessionIds,
        now: pick(["2026-12-08T00:00:00.000Z", "2027-06-01T00:00:00.000Z"]),
      }),
      () => ({
        _tag: "ReassignGroup",
        projectId,
        index: below(5),
        from: pick(TYPES),
        to: pick(TYPES),
      }),
      () => ({
        _tag: "AdvanceRetention",
        projectId,
        now: iso(now - below(20) * DAY),
      }),
      () => ({ _tag: "FenceDeletedProject", projectId }),
      () => ({ _tag: "RotateReceipts", behind: false }),
    ])();
  };
  const statementOf = () =>
    pick([
      `update basin_receipt_window set rotated_at = '${iso(now - 8 * DAY)}'`,
      `update error_issues set status = 'resolved', resolved_at = '${iso(now - 9 * DAY)}',
        resolved_until = '${iso(now - 2 * DAY)}' where fingerprint = 'print-1'`,
      "update error_issues set name = 'Mine', name_edited = true where fingerprint = 'print-2'",
      `update replay_erasures set erased_at = '${iso(now - 3 * DAY)}',
        resweep_done_at = '${iso(now - 2 * DAY)}'`,
      "delete from basin_identity_outbox where project_id = 1",
      "delete from replay_erasures",
      "delete from group_type_mappings where project_id = 2 and group_type_index = 1",
    ]);

  return {
    next: (): Step => {
      const roll = random();
      if (roll < 0.75) {
        return nextPage();
      }
      return roll < 0.92
        ? { kind: "command", command: commandOf() }
        : { kind: "statement", statement: statementOf() };
    },
    committed: (page: FoldPage) => {
      cursor = page.next;
    },
  };
};
