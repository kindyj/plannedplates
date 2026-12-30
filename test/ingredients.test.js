import assert from "node:assert/strict";
import { test } from "node:test";
import { buildGroceryList, displayLabel, groceryKey, guessSection, ingredientLabel, parseIngredientLine, parseIngredients, recipesUsing } from "../server/ingredients.js";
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
    section: "pantry",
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

test("fruit, vegetables and fresh herbs that were falling to the pantry are produce", () => {
  const names = [
    "grapes", "strawberries", "blueberries", "cherries", "peaches", "pears", "plums", "pineapple", "mango", "kiwi",
    "watermelon", "cantaloupe", "grapefruit", "clementines", "shallots", "yams", "jalapeno", "arugula", "spring mix",
    "swiss chard", "collard greens", "mustard greens", "brussels sprouts", "pumpkin", "eggplant", "asparagus",
    "green beans", "snap peas", "peas", "beets", "radishes", "turnips", "parsnips", "leeks", "artichokes", "okra",
    "mint", "dill", "thyme", "rosemary", "sage", "oregano", "chives", "tarragon", "lemongrass", "watercress", "frisee",
    "mache", "gai lan", "kohlrabi", "jicama", "celeriac", "daikon", "microgreens", "bean sprouts",
    "pak choy", "pak choi", "choy sum", "bokchoy",
  ];
  for (const name of names) {
    assert.equal(guessSection(name), "produce", name);
  }
});

test("meat and fish names that were falling to the pantry are meat", () => {
  const names = [
    "salami", "prosciutto", "pepperoni", "hot dogs", "chorizo", "brisket", "cod", "tilapia", "halibut", "trout",
    "catfish", "scallops", "crab", "lobster", "mussels", "clams",
  ];
  for (const name of names) {
    assert.equal(guessSection(name), "meat", name);
  }
});

test("cheeses and breads that were falling to the pantry are dairy and bakery", () => {
  for (const name of ["feta", "ricotta", "brie", "gruyere", "provolone"]) {
    assert.equal(guessSection(name), "dairy", name);
  }
  for (const name of ["naan", "croissants", "ciabatta", "brioche", "english muffins"]) {
    assert.equal(guessSection(name), "bakery", name);
  }
});

test("a listed food is read in the singular, the plural and with a size or a cut", () => {
  const produce = [
    "grape", "strawberry", "blueberry", "cherry", "peach", "pear", "plum", "clementine", "shallot", "yam", "mangoes", "kiwis",
    "jalapenos", "collard green", "mustard green", "brussels sprout", "green bean", "snap pea", "pea", "beet", "radish",
    "turnip", "parsnip", "leek", "artichoke", "chive", "microgreen", "bean sprout",
  ];
  for (const name of produce) {
    assert.equal(guessSection(name), "produce", name);
  }
  for (const name of ["hot dog", "scallop", "mussel", "clam", "crabs", "lobsters"]) {
    assert.equal(guessSection(name), "meat", name);
  }
  for (const name of ["croissant", "english muffin", "naans"]) {
    assert.equal(guessSection(name), "bakery", name);
  }
  assert.equal(guessSection("hot dog buns"), "bakery");
  assert.equal(guessSection("brioche buns"), "bakery");
});

test("each word that leaves a listed food the same food keeps it that food", () => {
  const plain = "fresh baby sliced chopped diced minced large small medium whole ripe organic raw leaves leaf sprigs sprig fillet fillets bunch bunches head heads pint pints of lb lbs pound pounds oz ounce ounces cup cups g kg".split(" ");
  for (const word of plain) {
    assert.equal(guessSection(`${word} cod`), "meat", word);
  }
  assert.equal(guessSection("1 lb fresh cod fillets"), "meat");
  assert.equal(guessSection("2 bunches of fresh dill"), "produce");
  assert.equal(guessSection("mint leaves"), "produce");
});

test("a canned or jarred line is shelved as it was", () => {
  for (const text of ["1 can pumpkin", "1 (15 oz) can pumpkin", "1 can peaches", "2 cans peas", "1 can artichokes", "1 can crab", "1 can clams", "1 jar artichokes"]) {
    assert.equal(parseIngredients(text)[0].section, "pantry", text);
  }
  assert.equal(parseIngredients("1 lb peaches")[0].section, "produce");
  assert.equal(parseIngredients("2 cups blueberries")[0].section, "produce");
  assert.equal(parseIngredients("1 can corn")[0].section, guessSection("corn"));
});

test("a name that holds a listed food and is something else stays where it was", () => {
  const pantry = [
    "pumpkin seeds", "pumpkin puree", "pumpkin pie filling", "pumpkin pie", "pumpkin ravioli", "mint chocolate chips",
    "split peas", "wasabi peas", "black eyed peas", "crab cakes", "crab boil seasoning", "dill pickles", "dill dip",
    "artichoke dip", "dried oregano", "ground sage", "rosemary crackers", "breath mints", "mint gum", "cherry coke",
    "peach rings", "grape nuts", "blueberry pancake mix", "mango sorbet", "mango chutney", "mango juice", "pineapple juice",
    "pineapple chunks", "maraschino cherries", "cherry pie filling", "tarragon vinegar", "lobster base", "clam chowder",
    "lobster bisque", "beet sugar", "canned peaches", "canned green beans", "hot dogs and beans", "pepperoni pizza",
    "crab rangoon", "jalapeno poppers", "shirataki yams", "candied yams", "peach cobbler", "thyme honey",
  ];
  for (const name of pantry) {
    assert.equal(guessSection(name), "pantry", name);
  }
  assert.equal(guessSection("frozen peas"), "frozen");
  assert.equal(guessSection("frozen green beans"), "frozen");
  assert.equal(guessSection("frozen crab cakes"), "frozen");
});

test("a name of a listed food with another food in it is guessed as before", () => {
  assert.equal(guessSection("crab and spinach dip"), "produce");
  assert.equal(guessSection("spinach and feta"), "produce");
  assert.equal(guessSection("lobster roll"), "bakery");
  assert.equal(guessSection("garlic naan"), "produce");
  assert.equal(guessSection("salami and cheese"), "dairy");
  assert.equal(guessSection("fennel salami"), "produce");
  assert.equal(guessSection("plum tomatoes"), "produce");
  assert.equal(guessSection("pumpkin bread"), "bakery");
  assert.equal(guessSection("dijon mustard"), "pantry");
  assert.equal(guessSection("chickpeas"), "pantry");
  assert.equal(guessSection("crab apples"), "produce");
  assert.equal(guessSection("thyme rosemary"), "pantry");
  assert.equal(guessSection("cod crab"), "pantry");
  assert.equal(guessSection("sausage"), "meat");
  assert.equal(guessSection("swiss cheese"), "dairy");
});

test("a herb is a mass word: its plural is another product and stays where it was", () => {
  for (const name of ["mints", "sages", "dills", "thymes", "rosemarys", "oreganos", "tarragons", "lemongrasses"]) {
    assert.equal(guessSection(name), "pantry", name);
  }
  assert.equal(guessSection("breath mints"), "pantry");
  assert.equal(guessSection("mint"), "produce");
  assert.equal(guessSection("chives"), "produce");
  assert.equal(guessSection("mint leaves"), "produce");
  assert.equal(guessSection("thyme sprigs"), "produce");
  assert.equal(guessSection("1 bunch of dill"), "produce");
  // A countable food keeps its plural.
  assert.equal(guessSection("pears"), "produce");
  assert.equal(guessSection("crabs"), "meat");
});

test("a leaf is not said of a fruit: grape leaves are a jar, not grapes", () => {
  for (const name of ["grape leaves", "grape leaf", "pear leaves", "pumpkin leaves"]) {
    assert.equal(guessSection(name), "pantry", name);
  }
  assert.equal(parseIngredients("1 jar grape leaves")[0].section, "pantry");
  assert.equal(guessSection("grapes"), "produce");
  assert.equal(guessSection("bunch of grapes"), "produce");
  assert.equal(guessSection("arugula leaves"), "produce");
  assert.equal(guessSection("mint leaves"), "produce");
  assert.equal(guessSection("collard green leaves"), "produce");
});

test("a herb measured in spoons or pinches is the dried jar and stays where it was", () => {
  const lines = [
    "1 tsp oregano", "1 tsp thyme", "1 tsp sage", "1 tsp rosemary", "1 tsp dill", "1 tbsp chives", "1 tsp mint", "1 tsp tarragon",
    "1 teaspoon oregano", "2 teaspoons thyme", "1 tablespoon chives", "2 tablespoons dill", "1/2 tsp rosemary", "1 pinch thyme",
    "1 tsp lemongrass",
  ];
  for (const line of lines) {
    assert.equal(parseIngredients(line)[0].section, "pantry", line);
  }
  // The same herb by the bunch, the cup or with no amount is the fresh one.
  for (const line of ["1 bunch dill", "1/4 cup chives", "1 oz thyme", "2 sprigs rosemary", "thyme"]) {
    assert.equal(parseIngredients(line)[0].section, "produce", line);
  }
  // A spoon of any other listed food is still that food.
  assert.equal(parseIngredients("1 tbsp feta")[0].section, "dairy");
  assert.equal(parseIngredients("1 tsp brie")[0].section, "dairy");
  assert.equal(parseIngredients("1 tbsp arugula")[0].section, "produce");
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

test("raspberries and blackberries are produce", () => {
  assert.equal(guessSection("raspberries"), "produce");
  assert.equal(guessSection("raspberry"), "produce");
  assert.equal(guessSection("blackberries"), "produce");
  assert.equal(guessSection("blackberry"), "produce");
  assert.equal(guessSection("fresh raspberries"), "produce");
  assert.equal(guessSection("1 pint blackberries"), "produce");
  assert.equal(parseIngredients("1 pint raspberries")[0].section, "produce");
  assert.equal(parseIngredients("2 cups blackberries")[0].section, "produce");
  assert.equal(parseIngredients("6 oz fresh blackberries")[0].section, "produce");
});

test("a name that holds raspberry or blackberry and is something else stays where it was", () => {
  const pantry = [
    "raspberry jam", "blackberry preserves", "raspberry jelly", "blackberry jelly", "raspberry vinaigrette", "raspberry tea",
    "raspberry leaf tea", "raspberry leaves", "raspberry leaf", "blackberry leaves", "raspberry syrup", "blackberry syrup",
    "raspberry sorbet", "raspberry pie", "blackberry pie", "raspberry extract", "blackberry liqueur", "raspberry vinegar",
    "dried raspberries", "dried blackberries", "canned blackberries", "raspberry preserves", "blackberry cobbler",
  ];
  for (const name of pantry) {
    assert.equal(guessSection(name), "pantry", name);
  }
  assert.equal(guessSection("raspberry yogurt"), "dairy");
  assert.equal(guessSection("blackberry yogurt"), "dairy");
  assert.equal(guessSection("frozen raspberries"), "frozen");
  assert.equal(guessSection("frozen blackberries"), "frozen");
  for (const line of ["1 can blackberries", "2 cans raspberries", "1 (6 oz) can raspberries", "1 jar raspberry jam", "2 jars blackberry preserves"]) {
    assert.equal(parseIngredients(line)[0].section, "pantry", line);
  }
});

test("peanut, almond, apple, cocoa and cookie butter and butter beans are pantry", () => {
  for (const name of ["peanut butter", "almond butter", "apple butter", "cocoa butter", "cookie butter", "butter beans"]) {
    assert.equal(guessSection(name), "pantry", name);
  }
});

test("a pantry butter is read with an amount, a unit and a few plain words", () => {
  const names = ["Peanut Butter", "peanut-butter", "butter bean", "peanut butter, creamy", "a jar of cookie butter", "baby butter beans"];
  for (const name of names) {
    assert.equal(guessSection(name), "pantry", name);
  }
  const plain = "creamy crunchy chunky smooth natural organic raw pure salted unsalted large small".split(" ");
  for (const word of plain) {
    assert.equal(guessSection(`${word} almond butter`), "pantry", word);
  }
  const lines = [
    "1 jar peanut butter", "2 jars apple butter", "2 tbsp peanut butter", "1 tablespoon almond butter", "1 tsp cocoa butter",
    "1/2 cup creamy peanut butter", "8 oz cocoa butter", "1 lb butter beans", "1 can butter beans", "2 cans large butter beans",
    "1 (16 ounce) jar natural peanut butter",
  ];
  for (const line of lines) {
    assert.equal(parseIngredients(line)[0].section, "pantry", line);
  }
  // Text with no leading number keeps its unit word in the name.
  for (const unit of "tsp teaspoon teaspoons tbsp tablespoon tablespoons cup cups oz ounce ounces lb lbs pound pounds g kg can cans jar jars".split(" ")) {
    assert.equal(guessSection(`${unit} peanut butter`), "pantry", unit);
  }
});

test("butter itself stays dairy, and butter lettuce and butternut squash stay produce", () => {
  assert.equal(guessSection("butter"), "dairy");
  assert.equal(guessSection("unsalted butter"), "dairy");
  assert.equal(guessSection("salted butter"), "dairy");
  assert.equal(guessSection("butter lettuce"), "produce");
  assert.equal(guessSection("butternut squash"), "produce");
});

test("a name that holds a pantry butter and is something else stays where it was", () => {
  const dairy = [
    "peanut butter cups", "peanut butter cup", "almond butter jar cake", "peanut butter cookies", "peanut butter ice cream", "almond butter granola",
    "butter bean stew", "cashew butter", "sunflower butter", "shea butter", "body butter", "garlic butter", "apple cider butter",
    "chocolate peanut butter", "honey almond butter", "salted caramel cookie butter", "baby cocoa butter",
    // Two foods on one line.
    "apple, butter", "apple and butter", "apple & butter", "apple/butter", "apple - butter", "butter, beans", "almonds butter",
    "peanut butter and butter",
  ];
  for (const name of dairy) {
    assert.equal(guessSection(name), "dairy", name);
  }
  assert.equal(guessSection("apple butter, apple"), "produce");
  assert.equal(guessSection("apple butter pork chops"), "meat");
  assert.equal(guessSection("chicken with peanut butter"), "meat");
  assert.equal(guessSection("pineapple butter"), "dairy");
  assert.equal(guessSection("peanut butterscotch"), "pantry");
  assert.equal(guessSection("butter beansprouts"), "dairy");
  assert.equal(guessSection("frozen butter beans"), "frozen");
});

test("lemongrass by the stalk is produce", () => {
  assert.equal(guessSection("lemongrass stalks"), "produce");
  assert.equal(guessSection("lemongrass stalk"), "produce");
  assert.equal(guessSection("2 stalks lemongrass"), "produce");
  assert.equal(guessSection("1 stalk lemongrass"), "produce");
  assert.equal(guessSection("stalks of fresh lemongrass"), "produce");
  assert.equal(guessSection("Lemongrass Stalks, chopped"), "produce");
  assert.equal(parseIngredients("2 stalks lemongrass")[0].section, "produce");
  assert.equal(parseIngredients("2 lemongrass stalks")[0].section, "produce");
});

test("the spelling brussel sprouts is produce", () => {
  assert.equal(guessSection("brussel sprouts"), "produce");
  assert.equal(guessSection("brussel sprout"), "produce");
  assert.equal(guessSection("Brussel Sprouts"), "produce");
  assert.equal(guessSection("fresh brussel sprouts"), "produce");
  assert.equal(parseIngredients("1 lb brussel sprouts")[0].section, "produce");
});

test("a stalk leaves a food that is not named for stalks another food", () => {
  const pantry = [
    "cod stalks", "salami stalk", "feta stalks", "naan stalk", "grape stalks", "dill stalks", "mint stalk", "stalk", "stalks",
  ];
  for (const name of pantry) {
    assert.equal(guessSection(name), "pantry", name);
  }
  assert.equal(guessSection("celery stalks"), "produce");
});

test("a name with lemongrass stalks or brussel sprouts that is something else stays where it was", () => {
  for (const name of ["lemongrass stalk tea", "lemongrass stalk paste", "lemongrasses stalks", "brussel", "sprouts", "brussel sprout chips"]) {
    assert.equal(guessSection(name), "pantry", name);
  }
  for (const line of ["1 tsp lemongrass stalks", "1 tbsp lemongrass stalk", "1 pinch lemongrass stalks", "1 can lemongrass stalks", "1 jar lemongrass stalks", "1 can brussel sprouts", "1 jar brussel sprouts"]) {
    assert.equal(parseIngredients(line)[0].section, "pantry", line);
  }
  assert.equal(guessSection("chicken with lemongrass stalks"), "meat");
  assert.equal(guessSection("frozen brussel sprouts"), "frozen");
  assert.equal(guessSection("sprouted bread"), "bakery");
  assert.equal(guessSection("bean sprouts"), "produce");
});

test("a stalk of asparagus, leek, chard, rhubarb or brussels sprouts is produce", () => {
  for (const name of [
    "asparagus stalks", "2 stalks asparagus", "leek stalks", "swiss chard stalks", "1 stalk brussels sprouts",
    "brussels sprout stalks", "brussel sprout stalk", "chard stalks", "rhubarb stalks", "3 stalks rhubarb",
  ]) {
    assert.equal(parseIngredients(name)[0].section, "produce", name);
  }
});

test("a stalk of collard greens, watercress, beet, kohlrabi or artichoke stays in the pantry", () => {
  for (const line of [
    "collard green stalks", "2 stalks collard greens", "watercress stalks", "beet stalks", "kohlrabi stalks", "artichoke stalks",
  ]) {
    assert.equal(parseIngredientLine(line).section, "pantry", line);
  }
});

test("a stalk of kale, spinach or bok choy is produce", () => {
  for (const line of ["kale stalks", "spinach stalks", "bok choy stalks"]) {
    assert.equal(parseIngredientLine(line).section, "produce", line);
  }
});

test("chard and rhubarb are not read inside a longer word", () => {
  for (const line of ["orchard", "pilchard", "pilchards", "1 can pilchards", "chardonnay", "rhubarby", "strawberryrhubarb"]) {
    assert.equal(parseIngredientLine(line).section, "pantry", line);
  }
});

test("chard, rhubarb and alfalfa sprouts are produce", () => {
  for (const name of ["chard", "rhubarb", "alfalfa sprouts"]) {
    assert.equal(guessSection(name), "produce", name);
  }
});

test("brussell sprouts and Brussel's sprouts are produce", () => {
  for (const name of ["brussell sprouts", "Brussel's sprouts", "Brussel\u2019s sprouts", "brussell sprout stalks"]) {
    assert.equal(guessSection(name), "produce", name);
  }
  assert.equal(parseIngredients("1 lb brussell sprouts")[0].section, "produce");
});

test("shaved or shredded brussels sprouts are produce", () => {
  for (const line of [
    "shaved brussels sprouts", "2 cups shredded brussels sprouts", "shredded brussel sprouts",
    "shaved brussell sprouts", "shredded Brussel's sprouts", "shredded fresh brussels sprouts",
  ]) {
    assert.equal(parseIngredients(line)[0].section, "produce", line);
  }
});

test("shaved and shredded leave any other listed food where it was", () => {
  for (const name of [
    "shredded asparagus", "shaved leek", "shredded chard", "shredded swiss chard", "shaved rhubarb",
    "shredded alfalfa sprouts", "shredded lemongrass", "shaved brie", "shredded provolone", "shaved prosciutto",
    "shredded crab", "shredded brisket", "shredded naan",
  ]) {
    assert.equal(guessSection(name), "pantry", name);
  }
  assert.equal(guessSection("brussels sprouts shredded"), "pantry");
});

test("a name with one of these vegetables that is something else stays where it was", () => {
  for (const name of [
    "rhubarb pie", "chard chips", "alfalfa", "alfalfa sprout tea", "alfalfa stalks", "brussell",
    "shredded brussels sprout kit", "bean sprout stalks",
  ]) {
    assert.equal(guessSection(name), "pantry", name);
  }
  for (const line of [
    "1 can rhubarb", "1 jar chard", "1 can asparagus stalks", "1 jar leek stalks", "1 can shredded brussels sprouts",
    "1 bag shredded brussels sprouts", "1 tsp chard", "1 tbsp rhubarb", "1 pinch alfalfa sprouts",
    "1 tbsp brussell sprouts", "1 tsp Brussel's sprouts", "1 tbsp asparagus stalks", "1 tbsp shredded brussels sprouts",
  ]) {
    assert.equal(parseIngredients(line)[0].section, "pantry", line);
  }
  assert.equal(parseIngredients("1 tbsp asparagus")[0].section, "produce");
  assert.equal(guessSection("chicken with rhubarb"), "meat");
  assert.equal(guessSection("frozen rhubarb"), "frozen");
});

const found = (onHand, name) => recipesUsing(onHand, [{ id: 1, names: [name] }]).length > 0;

test("a no is only read at the start of a word", () => {
  assert.equal(found("jalapeno peppers", "peppers"), true);
});

test("coarsely ground black pepper is the staple", () => {
  assert.equal(found("bell peppers", "coarsely ground black pepper"), false);
});

test("a full stop inside a number does not end what a no covers", () => {
  assert.equal(found("no 1.5 oz cans of beans", "beans"), false);
  assert.equal(found("no milk. beans", "beans"), true);
});

test("crushed red-pepper and ground red pepper are spices, not the vegetable", () => {
  for (const spice of ["crushed red-pepper", "ground red pepper", "1 tsp ground red-pepper"]) {
    assert.equal(found("bell peppers", spice), false, spice);
    assert.equal(found("red pepper flakes", spice), true, spice);
  }
  for (const name of ["red pepper", "roasted red peppers", "ground red peppers"]) assert.equal(found("bell peppers", name), true, name);
  assert.equal(found("ground beef", "ground beef"), true);
  assert.equal(found("beef", "1 lb ground beef"), true);
});

// Neither the vegetable nor "crushed" something else finds it; the flakes do.
const readAsSpice = (name) => {
  assert.equal(found("crushed tomatoes", name), false, name);
  assert.equal(found("bell peppers", name), false, name);
  assert.equal(found("red pepper flakes", name), true, name);
};

test("hyphenated crushed red-pepper flakes are the spice", () => {
  for (const name of ["crushed red-pepper flakes", "crushed red-pepper-flakes", "1 tsp Crushed Red-Pepper-Flakes", "crushed red-pepper flake"]) {
    readAsSpice(name);
    assert.equal(found("corn flakes", name), false, name);
  }
  assert.equal(found("crushed red-pepper-flakes", "red pepper flakes"), true);
});

test("red pepper, ground or crushed, and ground hot red pepper are the spice", () => {
  for (const name of ["red pepper, ground", "Red pepper, crushed", "ground hot red pepper", "1 tsp ground hot red-pepper"]) readAsSpice(name);
});

test("flakes after a ground red pepper are read with the word flakes", () => {
  for (const name of ["ground red pepper flakes", "ground hot red pepper flakes", "crushed red-pepper flakes"]) {
    assert.equal(found("corn flakes", name), false, name);
    assert.equal(found("red pepper flakes", name), true, name);
  }
});

test("red pepper alone, or with more after the comma, is still the vegetable", () => {
  for (const name of [
    "red pepper",
    "roasted red peppers",
    "hot red pepper",
    "red pepper, ground beef",
    "red pepper, crushed tomatoes",
    "roasted red pepper, crushed",
    "red pepper, sliced",
    "ground sweet red pepper",
    "ground hot red peppers",
    "crushed red-peppers",
  ]) {
    assert.equal(found("bell peppers", name), true, name);
  }
  assert.equal(found("crushed tomatoes", "crushed garlic"), true);
  assert.equal(found("ground beef", "ground beef"), true);
});

// The assertions from here on mark where each spelling stops. Those on a
// spelling that #114 does not list hold what was already answered, and decide
// nothing about it.
const stillVegetable = (name) => assert.equal(found("bell peppers", name), true, name);
const notTheSpice = (name) => assert.equal(found("red pepper flakes", name), false, name);

test("only crushed, written apart and in front, makes red-pepper the spice", () => {
  for (const name of [
    "red-pepper",
    "roasted red-pepper",
    "uncrushed red-pepper",
    "crushed-red-pepper",
    "crushed hot red-pepper",
    "crushed red, pepper",
  ]) {
    stillVegetable(name);
  }
  for (const name of ["red-pepper", "roasted red-pepper", "crushed redpepper"]) notTheSpice(name);
  stillVegetable("crushed red peppers");
});

test("crushed red-pepper takes only one following flake or flakes into its name", () => {
  assert.equal(found("sausage", "crushed red-pepper sausage"), true);
  assert.equal(found("flaked coconut", "crushed red-pepper flaked"), true);
  for (const name of ["crushed red-pepper, flakes", "crushed red-pepper - flakes", "crushed red-pepper flakes flakes"]) {
    assert.equal(found("corn flakes", name), true, name);
  }
});

test("ground red pepper is the spice only in that order, with at most one hot", () => {
  for (const name of [
    "unground red pepper",
    "stoneground red pepper",
    "chopped red pepper",
    "ground-red pepper",
    "ground hot-red pepper",
    "ground hot hot red pepper",
    "ground green pepper",
    "ground red, pepper",
    "ground red--pepper",
  ]) {
    stillVegetable(name);
  }
  for (const name of ["ground pepper", "ground hot pepper", "ground redpepper", "ground red onion", "hot red pepper"]) notTheSpice(name);
  assert.equal(found("bell peppers", "ground red pepper and crushed red-pepper"), false);
});

test("only the word flake or flakes, after one space or hyphen, is left out of ground red pepper", () => {
  for (const name of ["ground red pepper to taste", "ground red pepper flaked", "ground red pepper flakey", "ground red pepper, flakes", "ground red pepper - flakes"]) {
    assert.equal(found("bell peppers", name), false, name);
    assert.equal(found("red pepper flakes", name), true, name);
  }
  assert.equal(found("corn flakes", "ground red pepper flake"), false);
  // With a hyphen before "flakes" the name is not read as the spice.
  for (const name of ["ground red pepper-flakes", "red pepper-flakes"]) {
    stillVegetable(name);
    notTheSpice(name);
    assert.equal(found("corn flakes", name), true, name);
  }
});

test("the noun-first spice is the whole name, spaced and spelled as listed", () => {
  for (const name of [
    "red peppers, crushed",
    "red pepper, crushed, sliced",
    "red-pepper, ground",
    "hot red pepper, ground",
    "red pepper ground",
    "red pepper,ground",
    "red pepper, ",
    "red pepper, ground\nbeef",
  ]) {
    stillVegetable(name);
  }
  notTheSpice("pepper, ground");
});

test("run-together words, other peppers and other marks are not taken for these spellings", () => {
  for (const name of [
    "crushedred-pepper",
    "crushed bell-pepper",
    "crushed pepper",
    "groundred pepper",
    "ground hotred pepper",
    "bell pepper, crushed",
    "red pepper , ground",
    "red pepper, groundnuts",
    "red pepper flakey",
  ]) {
    stillVegetable(name);
  }
  for (const name of ["crushed pepper", "redpepper, ground"]) notTheSpice(name);
  assert.equal(found("crushed tomatoes", "crushed red-pepperflakes"), true);
  assert.equal(found("corn flakes", "crushed red-pepper,flakes"), true);
  assert.equal(found("bell peppers", "ground red pepper,flakes"), false);
  readAsSpice("crushed red pepper");
});

test("an extra word inside, before or after a spice spelling is not taken into it", () => {
  for (const name of [
    "red bell pepper, crushed",
    "red pepper mix, crushed",
    "red pepper, freshly ground",
    "ground red bell pepper",
    "ground chopped red pepper",
    "crushed red-bell pepper",
  ]) {
    stillVegetable(name);
  }
  assert.equal(found("sausage", "sausage crushed red-pepper"), true);
  assert.equal(found("beef", "beef ground red pepper"), true);
  assert.equal(found("sausage", "ground red pepper sausage"), true);
  assert.equal(found("pieces", "crushed red-pepper pieces"), true);
  assert.equal(found("bell peppers", "ground red pepper chili flakes"), false);
});

test("words after a spice spelling, such as to taste, do not change how it is read", () => {
  for (const name of ["crushed red-pepper to taste", "crushed red-pepper, to taste", "ground red pepper, to taste"]) {
    assert.equal(found("bell peppers", name), false, name);
    assert.equal(found("red pepper flakes", name), true, name);
  }
  assert.equal(found("corn flakes", "ground red pepper flakes, to taste"), false);
  assert.equal(found("corn flakes", "ground red pepper flakes to taste"), false);
  assert.equal(found("bell peppers", "ground red pepper pieces"), false);
  for (const name of ["red pepper, ground to taste", "red pepper, ground, to taste"]) stillVegetable(name);
});

test("each spelling keeps its own words and its own word boundary", () => {
  for (const name of [
    "ground red-pepper-flakes",
    "chopped red-pepper",
    "red pepper, chopped",
    "red pepper, flakes",
    "xcrushed red pepper",
    "ground red,pepper",
  ]) {
    stillVegetable(name);
  }
  notTheSpice("hot pepper, ground");
  assert.equal(found("red pepper flakes", "xcrushed pepper flakes"), true);
});

const shelved = (section, lines) => {
  for (const line of lines) assert.equal(parseIngredientLine(line).section, section, line);
};

test("a spice, tea or extract of a fresh food is pantry", () => {
  shelved("pantry", [
    "ground ginger", "celery seed", "crushed red pepper", "red pepper flakes", "cracked pepper", "black pepper",
    "ground black pepper", "white pepper", "cayenne pepper", "garlic salt", "celery salt", "lemon pepper seasoning",
    "salt and pepper", "salt & pepper", "ginger tea", "lemon extract", "fennel tea", "fennel extract", "fennel salt",
    "crushed fennel", "cracked fennel", "1 tsp ground black pepper", "black-pepper",
  ]);
});

test("each form word is read on either side of a produce word", () => {
  for (const word of "ground dried crushed cracked flakes powder seed seeds salt seasoning extract tea".split(" ")) {
    shelved("pantry", [`${word} ginger`, `ginger ${word}`]);
  }
  shelved("pantry", ["mint seasoning blend", "celery seeds", "fennel, ground", "fennel, seed", "fennel, seeds"]);
});

test("juice is pantry, except lemon and lime juice", () => {
  shelved("pantry", ["orange juice", "apple juice", "1 cup carrot juice"]);
  shelved("produce", ["lemon juice", "lime juice", "2 lemons juice", "limes juice", "juice oranges", "juice of 1 orange"]);
});

test("a line that says fresh is produce whatever its unit or form", () => {
  shelved("produce", [
    "2 tbsp chopped fresh mint", "1 tsp fresh oregano", "1 pinch fresh thyme", "1 tbsp fresh chard stalks",
    "fresh cracked pepper", "fresh garlic powder", "fresh or dried ginger", "fresh orange juice", "fresh ginger",
  ]);
  shelved("pantry", ["1 tsp oregano", "1 tbsp chives", "fresh tomato soup", "garlic powder", "fresh curry powder"]);
});

test("another food in the line still shelves it", () => {
  shelved("meat", ["black pepper bacon", "lemon pepper seasoning salmon", "ground ginger pork"]);
  shelved("dairy", ["white pepper jack cheese"]);
  shelved("produce", ["1 onion, salt and pepper", "ground ginger and carrot"]);
});

test("a form word that is not beside a produce word moves nothing", () => {
  shelved("meat", ["ground beef", "1 red pepper, ground beef"]);
  shelved("pantry", ["pumpkin seeds"]);
  shelved("produce", [
    "bell pepper", "tomatoes, crushed", "fennel, ground beets", "salted tomatoes", "teardrop tomatoes",
    "fennel spice", "1 tsp fennel",
  ]);
});

test("a white vegetable is not a spice pepper", () => {
  shelved("produce", ["1 white onion", "white potatoes", "white cabbage"]);
});

test("salt and pepper is read by all three words", () => {
  shelved("produce", ["rice and pepper", "salt with pepper"]);
});

test("the produce words after a spiced one are part of its name", () => {
  shelved("pantry", ["ground lemon pepper"]);
});

test("a listed food and a plural are produce words beside a form word or juice", () => {
  shelved("pantry", ["orange pineapple juice", "crushed tomatoes"]);
});

test("powder keeps a line in the pantry unless it says fresh", () => {
  shelved("pantry", ["chicken with garlic powder"]);
  shelved("produce", ["1 tbsp fresh basil or 1 tsp dried"]);
});
