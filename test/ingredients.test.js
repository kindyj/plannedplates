import assert from "node:assert/strict";
import { test } from "node:test";
import { buildGroceryList, displayLabel, groceryKey, guessSection, ingredientLabel, parseIngredientLine, parseIngredients } from "../server/ingredients.js";
import { pluralUnit } from "../client/src/lib/plural.mjs";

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

test("a dish with a meat in its name is shelved with the meat", () => {
  for (const name of [
    "chicken and broccoli",
    "steak and potatoes",
    "bacon and eggs",
    "chicken with mushrooms",
    "chicken parmesan",
    "chicken broccoli alfredo",
    "beef broccoli stir fry",
    "sausage and peppers",
    "corned beef and cabbage",
    "pork chops with apples",
    "chicken lettuce wraps",
    "turkey avocado sandwich",
    "bacon lettuce tomato",
    "ham and cheese omelet",
    "chicken cheese enchiladas",
    "salmon with lemon",
    "roast chicken with potatoes",
    "chicken corn chowder",
  ]) {
    assert.equal(guessSection(name), "meat", name);
  }
});

test("a meat named after what it is cooked with is still the meat", () => {
  for (const name of [
    "orange chicken",
    "lemon pepper chicken",
    "honey garlic chicken",
    "garlic butter shrimp",
    "pepper steak",
    "apple pork chops",
    "mushroom chicken",
    "butter chicken",
    "philly cheese steak",
  ]) {
    assert.equal(guessSection(name), "meat", name);
  }
});

test("with no meat in the name, the last food word shelves it", () => {
  assert.equal(guessSection("banana bread"), "bakery");
  assert.equal(guessSection("potato rolls"), "bakery");
  assert.equal(guessSection("pepper jack cheese"), "dairy");
  assert.equal(guessSection("romaine hearts"), "produce");
});

test("frozen and pantry names stay out of meat even with a meat word in them", () => {
  for (const name of [
    "chicken broth",
    "1 cup chicken broth",
    "beef stock",
    "chicken stock cubes",
    "fish sauce",
    "canned tuna",
    "canned salmon",
    "chicken noodle soup",
    "cream of chicken soup",
  ]) {
    assert.equal(guessSection(name), "pantry", name);
  }
  for (const name of ["frozen chicken nuggets", "frozen fish sticks", "frozen shrimp"]) {
    assert.equal(guessSection(name), "frozen", name);
  }
});

test("bok choy, radicchio, endive, escarole and fennel are produce", () => {
  for (const name of ["bok choy", "radicchio", "endive", "escarole", "fennel"]) {
    assert.equal(guessSection(name), "produce", name);
  }
});

test("the new produce words are read in the forms a person types", () => {
  for (const name of [
    "1 head bok choy",
    "baby bok choy",
    "1 head radicchio",
    "belgian endive",
    "curly endive",
    "1 bunch escarole",
    "fennel bulb",
    "2 fennel bulbs",
  ]) {
    assert.equal(guessSection(name), "produce", name);
  }
});

test("fennel seeds and ground fennel stay in the pantry", () => {
  for (const name of ["fennel seed", "fennel seeds", "ground fennel", "fennel pollen"]) {
    assert.equal(guessSection(name), "pantry", name);
  }
  assert.equal(guessSection("carrot and fennel seed"), "produce");
  assert.equal(guessSection("fennel seed sausage"), "meat");
});

test("a spelled-out unit is plural above 1 and singular up to 1", () => {
  assert.equal(pluralUnit("cup", 2), "cups");
  assert.equal(pluralUnit("cup", 1.5), "cups");
  assert.equal(pluralUnit("cup", 1), "cup");
  assert.equal(pluralUnit("cup", 0.5), "cup");
  assert.equal(pluralUnit("cup", 1.001), "cup");
});

test("each spelled-out unit has its own plural", () => {
  const plurals = { cup: "cups", can: "cans", clove: "cloves", pinch: "pinches", slice: "slices", bunch: "bunches", package: "packages", head: "heads" };
  for (const [unit, plural] of Object.entries(plurals)) assert.equal(pluralUnit(unit, 2), plural);
});

test("an abbreviated or unknown unit and a line with no unit stay as they are", () => {
  for (const unit of ["tsp", "tbsp", "oz", "lb", "g", "kg", "ml", "l", "", "stick"]) assert.equal(pluralUnit(unit, 3), unit);
  assert.equal(pluralUnit("cup", null), "cup");
});

test("a line is shown with a plural unit but stored and keyed as it was", () => {
  const line = parseIngredientLine("1 1/2 cups shredded cheese");
  assert.equal(displayLabel(line), "1.5 cups shredded cheese");
  assert.equal(ingredientLabel(line), "1.5 cup shredded cheese");
  assert.equal(displayLabel(parseIngredientLine("1 cup rice")), "1 cup rice");
  assert.equal(displayLabel(parseIngredientLine("3 onions")), "3 onions");
  assert.equal(groceryKey("shredded cheese", "cup"), "shredded cheese|cup");
  const list = buildGroceryList([
    { name: "onion", unit: "", quantity: 1, section: "produce", recipe_title: "A" },
    { name: "onion", unit: "", quantity: 1, section: "produce", recipe_title: "B" },
  ]);
  assert.equal(list[0].name, "onion");
  assert.equal(list[0].unit, "");
});
