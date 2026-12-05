import { expect, it } from "vitest";
import { createFakeLookupProvider } from "./testing.js";

// characterization: the fake is test support with no requirement of its own.
it("returns every scripted value for a scripted name", async () => {
  const fake = createFakeLookupProvider({
    pear: { calories: 57, protein: 0.4, fat: 0.1, carbohydrate: 15, sugars: 9.8, fibre: 3.1, salt: 0 },
  });
  expect(await fake.lookupProduct("pear")).toEqual({
    calories: 57,
    protein: 0.4,
    fat: 0.1,
    carbohydrate: 15,
    sugars: 9.8,
    fibre: 3.1,
    salt: 0,
  });
});

// characterization
it("returns none found for an unscripted name", async () => {
  const fake = createFakeLookupProvider({ pear: { calories: 57, protein: 0.4, fat: 0.1 } });
  expect(await fake.lookupProduct("plum")).toEqual({
    calories: null,
    protein: null,
    fat: null,
    carbohydrate: null,
    sugars: null,
    fibre: null,
    salt: null,
  });
});

// characterization
it("returns some missing when the script leaves keys out", async () => {
  const fake = createFakeLookupProvider({ pear: { calories: 57, fat: 0.1 } });
  const values = await fake.lookupProduct("pear");
  expect(values.calories).toBe(57);
  expect(values.protein).toBeNull();
  expect(values.fat).toBe(0.1);
});

// characterization
it("matches the name ignoring letter case and extra spaces", async () => {
  const fake = createFakeLookupProvider({ " PEAR ": { calories: 57, protein: 0.4, fat: 0.1 } });
  expect((await fake.lookupProduct("pear")).calories).toBe(57);
});

// characterization
it("throws a scripted error and records every call", async () => {
  const fake = createFakeLookupProvider({ pear: new Error("down") });
  await expect(fake.lookupProduct("pear", "run-1")).rejects.toThrow("down");
  await fake.lookupProduct("plum");
  expect(fake.calls).toEqual([{ name: "pear", runId: "run-1" }, { name: "plum" }]);
});
