import test from "node:test";
import assert from "node:assert/strict";
import loadHighs from "highs";
import { fitTargetCapacity, outdoorBucket } from "../src/scheduler.js";
import {
  DRAW_COLUMNS,
  normalizeRoster,
  prepareImportRoster,
  restoreImportedDraw,
} from "../src/roster.js";
import { solveSchedule } from "../src/solve.js";

const baseConfig = {
  solver_time_limit_seconds: 20,
  default_session_by_college: {},
  malleable_colleges: [],
  session_days: {},
};
let highsPromise;

function archer(id, {
  bow = "recurve",
  category = "advanced",
  gender = "open",
  college = "QUB",
  preference = "",
} = {}) {
  return normalizeRoster([{
    "First Name": id,
    "Last Name": "Archer",
    "Bow Type": bow,
    College: college,
    Gender: gender,
    Category: category,
    "Membership Number": id,
    "Which Days": "both days",
    "Session Preference": preference,
  }])[0];
}

async function solve(archers, options = {}) {
  highsPromise ??= loadHighs();
  const highs = await highsPromise;
  const { draw } = solveSchedule(highs, {
    archers,
    targets: options.targets ?? [1],
    details: options.details ?? ["Double"],
    config: { ...baseConfig, ...options.config },
    mode: options.mode ?? "Standard",
    vegasMode: options.vegasMode ?? false,
    flipOrder: options.flipOrder ?? false,
    existingDraw: options.existingDraw ?? [],
    faceOverrides: options.faceOverrides ?? {},
  });
  return draw;
}

function collegeCountsByTarget(draw) {
  const counts = new Map();
  for (const row of draw) {
    const key = `${row.Session}.${row.Target}`;
    if (!counts.has(key)) counts.set(key, new Map());
    const colleges = counts.get(key);
    colleges.set(row.College, (colleges.get(row.College) ?? 0) + 1);
  }
  return counts;
}

test("keeps physical 3s and 40 face pairs compatible", async () => {
  const archers = [
    archer("A1", { category: "advanced", college: "QUB" }),
    archer("A2", { category: "advanced", gender: "female", college: "UCC" }),
    archer("B1", { category: "beginner", college: "QUB" }),
    archer("B2", { category: "beginner", gender: "female", college: "UCC" }),
  ];
  const draw = await solve(archers);
  assert.equal(draw.length, 4);
  const faceA = new Set(draw.filter((row) => ["A", "C"].includes(row.Position)).map((row) => row["Target Face"]));
  const faceB = new Set(draw.filter((row) => ["B", "D"].includes(row.Position)).map((row) => row["Target Face"]));
  assert.equal(faceA.size, 1);
  assert.equal(faceB.size, 1);
  assert.deepEqual([...faceA], ["3s"]);
});

test("college default sessions are honoured", async () => {
  // QUB defaults to session 2; session 1 is listed first so an unweighted
  // solver would usually fill it.
  const archers = [
    archer("Q1", { college: "QUB" }),
    archer("Q2", { college: "QUB" }),
    archer("U1", { college: "UCD" }),
    archer("U2", { college: "UCD" }),
    archer("U3", { college: "UCD" }),
    archer("C1", { college: "UCC" }),
    archer("C2", { college: "UCC" }),
    archer("C3", { college: "UCC" }),
  ];
  const draw = await solve(archers, {
    targets: [1, 1],
    details: ["Double", "Double"],
    config: { default_session_by_college: { QUB: 2 } },
  });
  for (const row of draw.filter((entry) => entry.College === "QUB")) {
    assert.equal(row.Session, 2, `${row.Archer} should be in QUB's default session`);
  }
});

test("explicit session preference overrides the college default", async () => {
  const archers = [
    archer("Q1", { college: "QUB", preference: "1" }),
    archer("Q2", { college: "QUB" }),
    archer("U1", { college: "UCD" }),
    archer("U2", { college: "UCD" }),
  ];
  const draw = await solve(archers, {
    targets: [1, 1],
    details: ["Double", "Double"],
    config: { default_session_by_college: { QUB: 2 } },
  });
  assert.equal(draw.find((row) => row.Archer === "Q1 Archer").Session, 1);
});

test("clustering never outweighs the same-college triplet penalty", async () => {
  // Four RA archers could share a target, but only if three were from QUB.
  const archers = [
    archer("RA1", { college: "QUB" }),
    archer("RA2", { college: "QUB" }),
    archer("RA3", { college: "QUB" }),
    archer("RA4", { college: "UCC" }),
    archer("RI1", { category: "intermediate", college: "UCC" }),
    archer("RI2", { category: "intermediate", college: "UCC" }),
    archer("RI3", { category: "intermediate", college: "UCD" }),
    archer("RI4", { category: "intermediate", college: "UCD" }),
  ];
  const draw = await solve(archers, { targets: [2], mode: "Cluster by class" });
  for (const [target, colleges] of collegeCountsByTarget(draw)) {
    for (const [college, count] of colleges) {
      assert.ok(count < 3, `target ${target} has ${count} archers from ${college}`);
    }
  }
});

test("clusters classes into the two configured buckets in order", async () => {
  const archers = [
    archer("RB1", { category: "beginner", college: "QUB" }),
    archer("RB2", { category: "beginner", college: "UCC" }),
    archer("BB1", { bow: "barebow", category: "beginner", college: "QUB" }),
    archer("BB2", { bow: "barebow", category: "beginner", college: "UCC" }),
    archer("RA1", { category: "advanced", college: "QUB" }),
    archer("RA2", { category: "advanced", college: "UCC" }),
    archer("RI1", { category: "intermediate", college: "QUB" }),
    archer("RI2", { category: "intermediate", college: "UCC" }),
  ];
  const draw = await solve(archers, { targets: [2], mode: "Cluster by class" });
  const codesByTarget = new Map();
  for (const row of draw) {
    if (!codesByTarget.has(row.Target)) codesByTarget.set(row.Target, new Set());
    codesByTarget.get(row.Target).add(row["Category Code"].slice(0, 2));
  }
  // C + R (not RB) take the front targets; RB + B follow, even all-beginner.
  assert.deepEqual([...codesByTarget.get(1)].sort(), ["RA", "RI"]);
  assert.deepEqual([...codesByTarget.get(2)].sort(), ["BB", "RB"]);
});

test("only Campanile mode rejects an all-beginner target", async () => {
  const archers = [
    archer("RB1", { category: "beginner", college: "QUB" }),
    archer("RB2", { category: "beginner", college: "UCC" }),
    archer("RB3", { category: "beginner", college: "QUB" }),
    archer("RB4", { category: "beginner", college: "UCC" }),
  ];
  for (const mode of ["Standard", "Cluster by class"]) {
    const draw = await solve(archers, { mode });
    assert.equal(draw.length, 4, mode);
  }
  await assert.rejects(solve(archers, { mode: "Campanile" }));
});

function distancesByTarget(draw) {
  const distances = new Map();
  for (const row of draw) {
    const key = `${row.Session}.${row.Target}`;
    if (!distances.has(key)) distances.set(key, new Set());
    distances.get(key).add(outdoorBucket(row["Category Code"]));
  }
  return distances;
}

test("maps outdoor classes to their distance buckets", () => {
  const expected = {
    BBO: "30m", BBF: "30m", BIO: "40m", BIF: "40m",
    BAO: "50m", BAF: "50m", BG: "50m", BS: "50m", RBO: "50m", RBF: "50m",
    CO: "50mC", CF: "50mC", CG: "50mC", CS: "50mC",
    RIO: "60m", RIF: "60m", RAO: "70m", RAF: "70m", RG: "70m", RS: "70m",
  };
  for (const [code, bucket] of Object.entries(expected)) assert.equal(outdoorBucket(code), bucket, code);
});

const outdoorRoster = () => [
  archer("RA1", { category: "advanced", college: "QUB" }),
  archer("RA2", { category: "advanced", college: "UCC" }),
  archer("C1", { bow: "compound", category: "beginner", college: "QUB" }),
  archer("C2", { bow: "compound", category: "advanced", college: "UCC" }),
  archer("BB1", { bow: "barebow", category: "beginner", college: "QUB" }),
  archer("BB2", { bow: "barebow", category: "beginner", college: "UCC" }),
  archer("RB1", { category: "beginner", college: "UCD" }),
  archer("BA1", { bow: "barebow", category: "advanced", college: "UL" }),
];

test("outdoor mode keeps one distance per target, shortest first", async () => {
  const draw = await solve(outdoorRoster(), { targets: [4], mode: "Outdoor" });
  assert.equal(draw.length, 8);
  const distances = distancesByTarget(draw);
  for (const [target, set] of distances) assert.equal(set.size, 1, `target ${target} mixes ${[...set]}`);
  assert.deepEqual([1, 2, 3, 4].map((target) => [...distances.get(`1.${target}`)][0]), ["30m", "50m", "50mC", "70m"]);
  for (const row of draw) {
    assert.equal(row["Target Face"], outdoorBucket(row["Category Code"]) === "50mC" ? "60" : "122", row.Archer);
  }
});

test("outdoor mode ignores the 3s/40 face rules and face overrides", async () => {
  // A 3s and a 40 archer cannot share a Single target indoors.
  const archers = [archer("RA1", { college: "QUB" }), archer("RA2", { college: "UCC" })];
  const options = { details: ["Single"], faceOverrides: { 1: "40" } };
  await assert.rejects(solve(archers, { ...options, mode: "Standard" }));
  const draw = await solve(archers, { ...options, mode: "Outdoor" });
  assert.deepEqual(draw.map((row) => row["Target Face"]), ["122", "122"]);
});

test("outdoor mode leaves spare targets empty at the end", async () => {
  // Eight archers on ten targets: four distances need four targets.
  const draw = await solve(outdoorRoster(), { targets: [10], mode: "Outdoor" });
  const used = [...new Set(draw.map((row) => row.Target))].sort((left, right) => left - right);
  assert.deepEqual(used, [1, 2, 3, 4]);
});

test("outdoor college defaults outrank using fewer targets", async () => {
  // Four 70m archers fit one target, but QUB defaults to session 2 and
  // UCC to session 1, so two targets are used.
  const archers = [
    archer("Q1", { college: "QUB" }), archer("Q2", { college: "UL" }),
    archer("U1", { college: "UCC" }), archer("U2", { college: "UG" }),
  ];
  const draw = await solve(archers, {
    targets: [2, 2],
    details: ["Double", "Double"],
    mode: "Outdoor",
    config: { default_session_by_college: { QUB: 2, UCC: 1 } },
  });
  assert.equal(draw.find((row) => row.College === "QUB").Session, 2);
  assert.equal(draw.find((row) => row.College === "UCC").Session, 1);
});

test("outdoor flip order puts the longest distance first", async () => {
  const draw = await solve(outdoorRoster(), { targets: [4], mode: "Outdoor", flipOrder: true });
  const distances = distancesByTarget(draw);
  assert.deepEqual([1, 2, 3, 4].map((target) => [...distances.get(`1.${target}`)][0]), ["70m", "50mC", "50m", "30m"]);
});

test("outdoor mode allows a single-college target to keep distances apart", async () => {
  // The only 70m archers are both from QUB.
  const archers = [
    archer("RA1", { category: "advanced", college: "QUB" }),
    archer("RA2", { category: "advanced", college: "QUB" }),
    archer("RB1", { category: "beginner", college: "UCC" }),
    archer("RB2", { category: "beginner", college: "UCD" }),
  ];
  const draw = await solve(archers, { targets: [2], mode: "Outdoor" });
  const distances = distancesByTarget(draw);
  assert.deepEqual([...distances.get("1.1")], ["50m"]);
  assert.deepEqual([...distances.get("1.2")], ["70m"]);
});

test("outdoor mode prefers two colleges on a target when possible", async () => {
  const archers = [
    archer("RA1", { category: "advanced", college: "QUB" }),
    archer("RA2", { category: "advanced", college: "QUB" }),
    archer("RA3", { category: "advanced", college: "UCC" }),
    archer("RA4", { category: "advanced", college: "UCC" }),
  ];
  const draw = await solve(archers, { targets: [2], details: ["Single"], mode: "Outdoor" });
  for (const [target, colleges] of collegeCountsByTarget(draw)) {
    assert.equal(colleges.size, 2, `target ${target}`);
  }
});

test("outdoor mode ignores Vegas", async () => {
  const draw = await solve(outdoorRoster(), { targets: [4], mode: "Outdoor", vegasMode: true });
  assert.equal(draw.filter((row) => row["Target Face"] === "Vegas").length, 0);
});

test("allows four Vegas archers on one target", async () => {
  const archers = [
    archer("V1", { category: "advanced", college: "QUB" }),
    archer("V2", { category: "advanced", college: "UCC" }),
    archer("V3", { category: "advanced", college: "QUB" }),
    archer("V4", { category: "advanced", college: "UCC" }),
  ];
  const draw = await solve(archers, { vegasMode: true });
  assert.equal(draw.filter((row) => row["Target Face"] === "Vegas").length, 4);
});

test("allows a target with zero Vegas faces", async () => {
  const archers = [
    archer("I1", { category: "intermediate", college: "QUB" }),
    archer("I2", { category: "intermediate", college: "UCC" }),
    archer("I3", { category: "intermediate", college: "QUB" }),
    archer("I4", { category: "intermediate", college: "UCC" }),
  ];
  const draw = await solve(archers, { vegasMode: true });
  assert.equal(draw.filter((row) => row["Target Face"] === "Vegas").length, 0);
});

test("preserves old slots while new archers fill another target", async () => {
  const existingArchers = [
    archer("OLD1", { college: "QUB" }),
    archer("OLD2", { college: "UCC" }),
    archer("OLD3", { college: "QUB" }),
    archer("OLD4", { college: "UCC" }),
  ];
  const oldDraw = await solve(existingArchers);
  const archers = [
    ...existingArchers,
    archer("NEW1", { college: "QUB" }),
    archer("NEW2", { college: "UCC" }),
  ];
  const draw = await solve(archers, { targets: [2], existingDraw: oldDraw });
  const newSlots = new Map(draw.map((row) => [row["Membership Number"], `${row.Session}|${row.Target}|${row.Position}`]));
  for (const row of oldDraw) {
    assert.equal(newSlots.get(row["Membership Number"]), `${row.Session}|${row.Target}|${row.Position}`);
  }
});

test("new archers still avoid same-college triplets while old targets are kept", async () => {
  const existingArchers = [
    archer("OLD1", { college: "QUB" }),
    archer("OLD2", { college: "UCC" }),
  ];
  const oldDraw = await solve(existingArchers, { targets: [1] });
  const archers = [
    ...existingArchers,
    archer("NEW1", { college: "QUB" }),
    archer("NEW2", { college: "QUB" }),
    archer("NEW3", { college: "UCC" }),
    archer("NEW4", { college: "UCC" }),
  ];
  const draw = await solve(archers, { targets: [2], existingDraw: oldDraw });
  for (const [target, colleges] of collegeCountsByTarget(draw)) {
    for (const [college, count] of colleges) {
      assert.ok(count < 3, `target ${target} has ${count} archers from ${college}`);
    }
  }
});

test("uses the configured solver time limit", () => {
  const limits = [];
  const fakeHighs = {
    withModel: (_source, callback) => callback({
      options: { set: (options) => limits.push(options.time_limit) },
      getDimensions: () => ({ numCols: 0 }),
      getColName: () => "",
      run: () => {},
      getModelStatus: () => 8,
      info: { get: () => 0 },
    }),
  };
  const archers = [archer("T1", { college: "QUB" }), archer("T2", { college: "UCC" })];
  assert.throws(() => solveSchedule(fakeHighs, {
    archers,
    targets: [1],
    details: ["Double"],
    config: { ...baseConfig, solver_time_limit_seconds: 42 },
    mode: "Standard",
    vegasMode: false,
    existingDraw: [],
  }, () => 0), /No valid draw found/);
  assert.deepEqual(limits, [42]);
});

test("copies an existing shooting-list CSV without reassigning positions", async () => {
  const archers = [
    archer("COPY1", { college: "QUB" }),
    archer("COPY2", { college: "UCC" }),
    archer("COPY3", { college: "QUB" }),
    archer("COPY4", { college: "UCC" }),
  ];
  const sourceDraw = await solve(archers);
  const table = {
    columns: DRAW_COLUMNS,
    data: sourceDraw.map((row) => DRAW_COLUMNS.map((column) => String(row[column]))),
  };
  const restored = restoreImportedDraw(table, prepareImportRoster(table));
  const originalSlots = sourceDraw.map((row) => `${row["Membership Number"]}|${row.Session}|${row.Target}|${row.Position}`).sort();
  const copiedSlots = restored.map((row) => `${row["Membership Number"]}|${row.Session}|${row.Target}|${row.Position}`).sort();
  assert.deepEqual(copiedSlots, originalSlots);
});

test("adds the minimum target needed for a 140-archer default roster", () => {
  assert.deepEqual(
    fitTargetCapacity([17, 17], ["Double", "Double"], 140),
    [18, 17],
  );
  assert.deepEqual(
    fitTargetCapacity([17, 17], ["Double", "Double"], 136),
    [17, 17],
  );
});
