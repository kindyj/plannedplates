import assert from "node:assert/strict";
import { test } from "node:test";
import { buildGroceryList, guessSection, parseIngredientLine, parseIngredients } from "../server/ingredients.js";

test("reads a quantity, a unit and a name from a typed line", () => {
  assert.deepEqual(parseIngredientLine("2 cups flour"), { quantity: 2, unit: "cup", name: "flour", section: "pantry" });
  assert.deepEqual(parseIngredientLine("1 1/2 lbs chicken thighs"), {
    quantity: 1.5,
    unit: "lb",
    name: "chicken thighs",
    section: "meat",
  });
  assert.deepEqual(parseIngredientLine("1/4 tsp. salt"), { quantity: 0.25, unit: "tsp", name: "salt", section: "pantry" });
});

test("a countable food has no unit", () => {
  assert.deepEqual(parseIngredientLine("3 onions"), { quantity: 3, unit: "", name: "onions", section: "produce" });
});

test("a line with no number keeps its whole text as the name", () => {
  assert.deepEqual(parseIngredientLine("salt and pepper"), {
    quantity: null,
    unit: "",
    name: "salt and pepper",
    section: "produce",
  });
});

test("a unit word alone after the number is the food, not a unit", () => {
  assert.equal(parseIngredientLine("2 cloves").name, "cloves");
});

test("blank lines are skipped", () => {
  assert.equal(parseIngredients("1 egg\n\n   \n2 tbsp butter").length, 2);
});

test("frozen and canned foods go to their own aisles", () => {
  assert.equal(guessSection("frozen corn"), "frozen");
  assert.equal(guessSection("canned tomatoes"), "pantry");
  assert.equal(guessSection("tomatoes"), "produce");
});

test("the grocery list adds up the same food across recipes", () => {
  const list = buildGroceryList([
    { quantity: 1, unit: "", name: "Onion", section: "produce", recipe_title: "Tacos" },
    { quantity: 2, unit: "", name: "onions", section: "produce", recipe_title: "Soup" },
    { quantity: 1, unit: "cup", name: "rice", section: "pantry", recipe_title: "Tacos" },
    { quantity: null, unit: "", name: "salt", section: "pantry", recipe_title: "Soup" },
    { quantity: 1, unit: "lb", name: "chicken", section: "meat", recipe_title: "Soup" },
  ]);
  assert.deepEqual(
    list.map((i) => [i.section, i.name, i.quantity, i.recipes]),
    [
      ["produce", "Onion", 3, ["Tacos", "Soup"]],
      ["meat", "chicken", 1, ["Soup"]],
      ["pantry", "rice", 1, ["Tacos"]],
      ["pantry", "salt", null, ["Soup"]],
    ],
  );
});

test("the same food in different units stays on separate lines", () => {
  const list = buildGroceryList([
    { quantity: 1, unit: "cup", name: "milk", section: "dairy", recipe_title: "A" },
    { quantity: 2, unit: "tbsp", name: "milk", section: "dairy", recipe_title: "B" },
  ]);
  assert.equal(list.length, 2);
});

test("a dish named for a food is shelved by its last food word", () => {
  assert.equal(guessSection("Garlic bread"), "bakery");
  assert.equal(guessSection("corn tortillas"), "bakery");
  assert.equal(guessSection("garlic butter"), "dairy");
  assert.equal(guessSection("butter lettuce"), "produce");
  assert.equal(guessSection("cream of mushroom soup"), "pantry");
  assert.equal(guessSection("sweet potato"), "produce");
  assert.equal(guessSection("chicken breast"), "meat");
});

test("a head is a unit, and romaine is produce", () => {
  assert.deepEqual(parseIngredientLine("1 head romaine"), { quantity: 1, unit: "head", name: "romaine", section: "produce" });
  assert.deepEqual(parseIngredientLine("2 heads cauliflower"), { quantity: 2, unit: "head", name: "cauliflower", section: "produce" });
  assert.equal(parseIngredientLine("1 head of lettuce").name, "lettuce");
  assert.equal(guessSection("romaine"), "produce");
});
