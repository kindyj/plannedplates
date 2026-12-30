import { pluralUnit } from "../client/src/lib/plural.mjs";

export const SECTIONS = ["produce", "meat", "dairy", "bakery", "pantry", "frozen", "other"];

const UNIT_ALIASES = {
  tsp: ["tsp", "teaspoon", "teaspoons"],
  tbsp: ["tbsp", "tablespoon", "tablespoons"],
  cup: ["cup", "cups", "c"],
  oz: ["oz", "ounce", "ounces"],
  lb: ["lb", "lbs", "pound", "pounds"],
  g: ["g", "gram", "grams"],
  kg: ["kg", "kilogram", "kilograms"],
  ml: ["ml", "milliliter", "milliliters"],
  l: ["l", "liter", "liters"],
  can: ["can", "cans"],
  clove: ["clove", "cloves"],
  pinch: ["pinch", "pinches"],
  slice: ["slice", "slices"],
  bunch: ["bunch", "bunches"],
  package: ["package", "packages", "pkg"],
  head: ["head", "heads"],
};
const UNITS = new Map(Object.entries(UNIT_ALIASES).flatMap(([unit, names]) => names.map((n) => [n, unit])));

const SECTION_WORDS = {
  produce:
    "onion garlic tomato potato carrot celery pepper lettuce spinach kale broccoli cauliflower zucchini cucumber mushroom avocado lemon lime apple banana berry berries orange cilantro parsley basil ginger scallion cabbage corn squash herb romaine bok radicchio endive escarole fennel",
  meat: "chicken beef pork turkey bacon sausage ham steak lamb salmon shrimp fish tuna",
  dairy: "milk butter cheese cream yogurt egg eggs parmesan mozzarella cheddar",
  bakery: "bread bun buns tortilla tortillas bagel pita roll rolls baguette",
  frozen: "frozen",
};
const SECTION_BY_WORD = new Map(
  Object.entries(SECTION_WORDS).flatMap(([section, words]) => words.split(" ").map((w) => [w, section])),
);

// Foods whose name used to fall to the pantry, each with the kind of food it
// is. Written as one person types it, in the singular. The kind decides which
// forms and which plain words leave the name the same food (below).
//   herb: a mass word, typed as it is: "mints" is sweets, not the herb.
//   leafy: sold by the leaf or bunch; plural as typed.
//   fruit, vegetable, fish, meat, dairy, bakery: countable; plural as typed.
const LISTED_FOODS = {
  produce: {
    herb: "mint dill thyme rosemary sage oregano chive chives tarragon lemongrass",
    leafy: "arugula spring-mix swiss-chard chard rhubarb collard-green mustard-green watercress frisee mache gai-lan microgreen pak-choy pak-choi choy-sum bokchoy",
    fruit: "grape strawberry blueberry raspberry blackberry cherry peach pear plum pineapple mango kiwi watermelon cantaloupe grapefruit clementine pumpkin eggplant",
    vegetable: "shallot yam jalapeno brussels-sprout brussel-sprout brussell-sprout brussel-s-sprout alfalfa-sprout asparagus green-bean snap-pea pea beet radish turnip parsnip leek artichoke okra kohlrabi jicama celeriac daikon bean-sprout",
  },
  meat: {
    meat: "salami prosciutto pepperoni hot-dog chorizo brisket",
    fish: "cod tilapia halibut trout catfish scallop crab lobster mussel clam",
  },
  dairy: { dairy: "feta ricotta brie gruyere provolone" },
  bakery: { bakery: "naan croissant ciabatta brioche english-muffin" },
};
const LISTED_FOOD_PARTS = Object.entries(LISTED_FOODS).flatMap(([section, kinds]) =>
  Object.entries(kinds).flatMap(([kind, names]) =>
    names.split(" ").map((name) => ({ section, kind, name, parts: name.split("-") })),
  ),
);
// Words that leave a food the same food, with the kinds each is NOT said of.
// Fruit is not sold by the leaf: "grape leaves" are a jarred product, not
// grapes. A word with no kinds listed is said of every kind.
const PLAIN_WORDS = new Map([
  ...("fresh baby sliced chopped diced minced large small medium whole ripe organic raw of lb lbs pound pounds oz ounce ounces cup cups g kg pint pints sprigs sprig fillet fillets bunch bunches head heads".split(" ").map((w) => [w, []])),
  ...["leaves", "leaf"].map((w) => [w, ["fruit"]]),
]);
// Brussels sprouts as typed. "Brussel's" is read as the words "brussel" "s".
const BRUSSELS = ["brussels-sprout", "brussel-sprout", "brussell-sprout", "brussel-s-sprout"];
// Words said of a few listed foods and no others. A stalk is said on either
// side of the name; a cut is said in front of it.
const STALK_FOODS = new Set(["lemongrass", "asparagus", "leek", "chard", "swiss-chard", "rhubarb", ...BRUSSELS]);
const CUT_FOODS = new Set(BRUSSELS);
const STALK_WORDS = new Set(["stalk", "stalks"]);
const CUT_WORDS = new Set(["shaved", "shredded"]);
// A herb measured in spoons or pinches is the dried jar in a recipe, unless the
// line says it is fresh. A line with a stalk or a cut word, or one of these
// foods, is read the same way.
const SPOON_UNITS = new Set(["tsp", "tbsp", "pinch"]);
const NOT_BY_THE_SPOON = new Set(["chard", "rhubarb", "alfalfa-sprout", "brussell-sprout", "brussel-s-sprout"]);

// Whether a typed word is this word or, for a kind that has one, its plural.
function isForm(word, part, kind) {
  if (word === part) return true;
  if (kind === "herb") return false;
  if (word === `${part}s` || word === `${part}es`) return true;
  return part.endsWith("y") && word === `${part.slice(0, -1)}ies`;
}

// The section of a name that is one of the listed foods and nothing else but
// words that leave it the same food ("2 lb fresh cod fillets"); otherwise
// undefined, and the name is guessed as before. A name that holds any other
// word ("pumpkin pie", "mint gum", "crab and spinach dip", "1 can peaches") is
// not the food itself, whatever the word.
function listedFoodSection(words, unit) {
  let found;
  const plain = [];
  const stalks = [];
  const cuts = [];
  for (let i = 0; i < words.length; ) {
    if (STALK_WORDS.has(words[i])) {
      stalks.push(words[i]);
      i++;
      continue;
    }
    if (CUT_WORDS.has(words[i])) {
      cuts.push({ afterFood: Boolean(found) });
      i++;
      continue;
    }
    if (PLAIN_WORDS.has(words[i])) {
      plain.push(words[i]);
      i++;
      continue;
    }
    const food = LISTED_FOOD_PARTS.find(({ parts, kind }) => parts.every((part, k) => isForm(words[i + k], part, kind)));
    if (!food || found) return undefined;
    found = food;
    i += food.parts.length;
  }
  if (!found) return undefined;
  if (SPOON_UNITS.has(unit) && !plain.includes("fresh") && (found.kind === "herb" || NOT_BY_THE_SPOON.has(found.name) || stalks.length || cuts.length)) {
    return undefined;
  }
  if (stalks.length && !STALK_FOODS.has(found.name)) return undefined;
  if (cuts.length && (!CUT_FOODS.has(found.name) || cuts.some((cut) => cut.afterFood))) return undefined;
  if (plain.some((w) => PLAIN_WORDS.get(w).includes(found.kind))) return undefined;
  return found.section;
}

// The pantry foods named for butter. Their words are matched side by side, so
// "apple, butter" stays two foods.
const PANTRY_BUTTER = /(?:peanut|almond|apple|cocoa|cookie)[ -]butter|(?:baby )?butter[ -]beans?/;
// The only other words such a name may hold and still be that food. What kind
// it is may be said on either side; an amount or a container only in front,
// because "peanut butter cups" is something else.
const BUTTER_KINDS = "creamy crunchy chunky smooth natural organic raw pure salted unsalted large small".split(" ");
const BUTTER_AMOUNTS = "a of jar jars can cans tsp teaspoon teaspoons tbsp tablespoon tablespoons cup cups oz ounce ounces lb lbs pound pounds g kg".split(" ");
const WORDS_AFTER_BUTTER = new Set(BUTTER_KINDS);
const WORDS_BEFORE_BUTTER = new Set([...BUTTER_KINDS, ...BUTTER_AMOUNTS]);

function isPantryButter(name) {
  const match = PANTRY_BUTTER.exec(name);
  if (!match) return false;
  const only = (text, allowed) => (text.match(/[a-z]+/g) ?? []).every((word) => allowed.has(word));
  return only(name.slice(0, match.index), WORDS_BEFORE_BUTTER) && only(name.slice(match.index + match[0].length), WORDS_AFTER_BUTTER);
}

// Beside a produce word, one of these names a spice, tea or extract of it and
// not the fresh food.
const FORM_WORDS = new Set("ground dried crushed cracked flakes powder seed seeds salt seasoning extract tea".split(" "));
// Peppers that are a spice by their own name.
const SPICE_PEPPERS = new Set(["black", "white", "cayenne"]);
// The juices bought as the fruit.
const FRESH_JUICES = new Set(["lemon", "lemons", "lime", "limes"]);

function isProduceWord(word = "") {
  if ((SECTION_BY_WORD.get(word) ?? SECTION_BY_WORD.get(singular(word))) === "produce") return true;
  return LISTED_FOOD_PARTS.some(({ section, parts, kind }) => section === "produce" && parts.length === 1 && isForm(word, parts[0], kind));
}

// The places, among the words of a name, of the produce words that name a
// spice, juice, tea or extract. Words are beside each other with only spaces,
// hyphens or colors between them, so "red pepper, ground beef" has no "ground
// pepper"; a comma is passed over only before a "ground", "seed" or "seeds"
// that ends the name ("fennel, ground"). The produce words in a row with one
// are part of the same name, as in "lemon pepper seasoning". A juice is named
// for the word before it: "juice oranges" are oranges.
function spicePlaces(name) {
  const places = new Set();
  let at = 0;
  for (const part of name.replace(/,(?= *(?:ground|seeds?) *$)/, " ").split(/[^a-z\s&-]+/)) {
    // "&" is kept as a word for "salt & pepper"; it has no place in the name.
    const all = (part.match(/[a-z]+|&/g) ?? []).map((word) => ({ word, at: word === "&" ? -1 : at++ }));
    const words = all.filter(({ word }) => !COLORS.has(word));
    const found = [];
    all.forEach(({ word }, i) => {
      if (word !== "pepper") return;
      const before = all[i - 1]?.word;
      if (SPICE_PEPPERS.has(before) || ((before === "and" || before === "&") && all[i - 2]?.word === "salt")) {
        found.push(words.indexOf(all[i]));
      }
    });
    words.forEach(({ word }, i) => {
      const before = words[i - 1]?.word;
      const after = words[i + 1]?.word;
      if (!isProduceWord(word)) return;
      if (FORM_WORDS.has(before) || FORM_WORDS.has(after) || (after === "juice" && !FRESH_JUICES.has(word))) found.push(i);
    });
    for (const i of found) {
      places.add(words[i].at);
      for (let j = i - 1; isProduceWord(words[j]?.word); j--) places.add(words[j].at);
      for (let j = i + 1; isProduceWord(words[j]?.word); j++) places.add(words[j].at);
    }
  }
  return places;
}

function singular(word) {
  if (word.endsWith("ies")) return word;
  if (word.endsWith("oes")) return word.slice(0, -2);
  return word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;
}

// Best guess at the store section from the ingredient's name. "frozen" wins
// over the food it describes; canned, dried and soup names are shelved in the
// pantry. A produce word that names a spice, juice, tea or extract does not
// count, unless the line says "fresh". Otherwise a meat word decides, because a
// dish named for a meat is bought as that meat ("chicken and broccoli", "lemon chicken"); with no meat
// word, the last word that names a food decides, because the last word is what
// is bought ("garlic bread" is bread, "corn tortillas" are tortillas).
export function guessSection(name, unit = "") {
  const words = name.toLowerCase().match(/[a-z]+/g) ?? [];
  if (words.includes("frozen")) return "frozen";
  const spices = spicePlaces(name.toLowerCase());
  const fresh = words.includes("fresh");
  if (words.some((w) => ["canned", "sauce", "soup", "paste", "broth", "stock", "oil"].includes(w))) return "pantry";
  if (!fresh && words.some((w) => w === "dried" || w === "powder")) return "pantry";
  if (isPantryButter(name.toLowerCase())) return "pantry";
  // A canned or jarred line is shelved as it was before the listed foods.
  const listed = unit === "can" ? undefined : listedFoodSection(words, unit);
  if (listed) return listed;
  // Fennel pollen is kept as it was pending the open question on #78.
  const pollen = words.includes("fennel") && words.includes("pollen");
  const sections = words.filter((w, i) => !(pollen && w === "fennel") && (fresh || !spices.has(i))).map((word) => SECTION_BY_WORD.get(word) ?? SECTION_BY_WORD.get(singular(word))).filter(Boolean);
  return sections.includes("meat") ? "meat" : (sections.at(-1) ?? "pantry");
}

function parseQuantity(text) {
  const mixed = /^(\d+)\s+(\d+)\/(\d+)$/.exec(text);
  if (mixed) return Number(mixed[1]) + Number(mixed[2]) / Number(mixed[3]);
  const fraction = /^(\d+)\/(\d+)$/.exec(text);
  if (fraction) return Number(fraction[1]) / Number(fraction[2]);
  return Number(text);
}

// Reads one line a person typed, such as "1 1/2 cups flour" or "salt".
export function parseIngredientLine(line) {
  const text = line.trim().replace(/\s+/g, " ");
  if (!text) return null;
  const match = /^(\d+ \d+\/\d+|\d+\/\d+|\d+(?:\.\d+)?)\s*(.*)$/.exec(text);
  if (!match || !match[2]) return { quantity: null, unit: "", name: text, section: guessSection(text) };

  const quantity = parseQuantity(match[1]);
  const [first, ...rest] = match[2].split(" ");
  const unit = UNITS.get(first.toLowerCase().replace(/\.$/, ""));
  const name = unit && rest.length ? rest.join(" ").replace(/^of /i, "") : match[2];
  if (!Number.isFinite(quantity) || quantity <= 0) {
    return { quantity: null, unit: "", name: text, section: guessSection(text) };
  }
  return { quantity, unit: unit && rest.length ? unit : "", name, section: guessSection(name, unit) };
}

export function parseIngredients(text) {
  return text.split(/\r?\n/).map(parseIngredientLine).filter(Boolean);
}

// One ingredient as a person would write it on a list: "1.5 cup rice", "salt".
export function ingredientLabel({ quantity, unit, name }) {
  return [quantity == null ? "" : String(Math.round(quantity * 100) / 100), unit, name].filter(Boolean).join(" ");
}

// The same line as it is shown: a spelled-out unit is plural above 1. Not for
// storing; a stored line is written by `ingredientLabel`.
export function displayLabel({ quantity, unit, name }) {
  return ingredientLabel({ quantity, unit: pluralUnit(unit, quantity), name });
}

export function groceryKey(name, unit) {
  const words = name.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return `${words.map(singular).join(" ")}|${unit}`;
}

// Words that do not say which food a line names: amounts and how it is
// prepared.
const NOT_A_FOOD = new Set(
  [
    ...UNITS.keys(),
    ..."and the with for from half bag box jar bottle some few lot left leftover fresh frozen dried canned large small medium whole chopped diced sliced minced cooked raw boneless skinless ground".split(
      " ",
    ),
  ].map(singular),
);
// What every kitchen is taken to have, and the words that only say which kind
// or how it is used:
// "olive oil" and "black pepper" are staples, "bell pepper" and "olives" are food.
const STAPLES = new Set(["salt", "pepper", "oil", "water"]);
const STAPLE_KINDS = new Set(
  "kosher sea table black white olive vegetable canola cooking extra virgin coarse coarsely freshly cracked divided taste".split(" "),
);
// Spices named for pepper that are neither the staple nor the vegetable, each
// read as one word of its own. "red pepper" alone is the vegetable.
const PEPPER_SPICES = [
  [/\bcayenne pepper\b/g, "cayenne"],
  [/\b(?:crushed )?(?:red )?pepper flakes?\b|\bcrushed red pepper\b|\bcrushed red-pepper(?:[ -]flakes?)?\b|\bground (?:hot )?red[ -]pepper\b(?![ -]flakes?\b)/g, "pepperflakes"],
  // Written with the noun first, only when that is the whole name: in
  // "1 red pepper, ground beef" the pepper is the vegetable.
  [/^red pepper, (?:ground|crushed)$/g, "pepperflakes"],
];
// A color tells two foods apart but does not name one: "black beans" should
// not find "black olives".
const COLORS = new Set(["black", "white", "red", "green", "yellow"]);

// The words of one item that name its food. None for a staple, which is
// told by the word as written: "pepper" is the spice, "peppers" are food.
function foodWords(item) {
  const name = PEPPER_SPICES.reduce((text, [spice, word]) => text.replace(spice, word), item.toLowerCase());
  const words = (name.match(/\p{L}{3,}/gu) ?? []).filter((word) => !NOT_A_FOOD.has(singular(word)));
  const staple = words.some((word) => STAPLES.has(word)) && words.every((word) => STAPLES.has(word) || STAPLE_KINDS.has(word));
  return staple ? [] : words.map(singular).filter((word) => !COLORS.has(word));
}

// "no peanuts" and "without peanuts" say what is not there, up to the end of
// the item, sentence or bracket. "no-boil noodles" are noodles.
const NOT_THERE = /(?<![\p{L}-])(?:no|without)\s(?:[^.!?)]|[.!?](?=\S))*/giu;

// The ids of the recipes that use something the person listed as on hand,
// those with the largest share of their food on hand first. Each recipe is its
// `id` and the `names` of its ingredients, matched by the words of the names,
// so "chicken" finds "chicken thighs". Staples count neither for nor against.
// A recipe with no ingredients is matched by its `title`, which does not say
// how much of it is on hand, so it comes after every recipe matched by its
// ingredients.
export function recipesUsing(onHand, recipes) {
  const have = new Set(onHand.split(/[\n,;]+/).flatMap((item) => foodWords(item.replace(NOT_THERE, " "))));
  return recipes
    .map((recipe) => {
      const byTitle = recipe.names.length === 0;
      const foods = (byTitle ? [recipe.title] : recipe.names).map(foodWords).filter((words) => words.length > 0);
      const used = foods.filter((words) => words.some((word) => have.has(word))).length;
      return { id: recipe.id, byTitle, used, share: used / foods.length };
    })
    .filter((match) => match.used > 0)
    .sort((a, b) => a.byTitle - b.byTitle || b.share - a.share || b.used - a.used)
    .map((match) => match.id);
}

// A saved recipe as the meal planner is shown it, its ingredients numbered.
export function savedRecipeText(recipe, number) {
  const rows = recipe.ingredients.map((row, i) => `${i + 1}. ${ingredientLabel(row)}`);
  return [`Recipe ${number}: ${recipe.title}`, ...(rows.length > 0 ? rows : ["(no ingredients listed)"])].join("\n");
}

// The first `most` recipes, in the order given, whose text together fits in
// `room` characters. One too long to fit is passed over, and none is taken
// from `recipes` once there are enough.
export function recipesThatFit(recipes, room, most = Infinity) {
  const chosen = [];
  let left = room;
  for (const recipe of recipes) {
    const size = savedRecipeText(recipe, chosen.length + 1).length;
    if (size > left) continue;
    left -= size;
    chosen.push(recipe);
    if (chosen.length >= most) break;
  }
  return chosen;
}

// The rows of a recipe that are still to be bought. `have` is the names of the
// ingredients on hand and `haveAt` the place in the recipe each was seen at.
// Each name accounts for one row: the one at its place, or, when that row now
// has another name or no place was given, the first row of that name that is
// left.
export function rowsToBuy(rows, have, haveAt = []) {
  const left = new Set(rows.keys());
  const moved = have.filter((name, i) => !(rows[haveAt[i]]?.name === name && left.delete(haveAt[i])));
  for (const name of moved) {
    const at = [...left].find((i) => rows[i].name === name);
    if (at !== undefined) left.delete(at);
  }
  return [...left].map((i) => rows[i]);
}

// Combines the ingredients of every planned recipe into one list. Lines with
// the same name and unit are added together; a line with no quantity keeps the
// item on the list without a number. A row may carry its `key`, as `groceryKey`
// writes it, when the caller has worked it out already.
export function buildGroceryList(rows) {
  const items = new Map();
  for (const row of rows) {
    const key = row.key ?? groceryKey(row.name, row.unit);
    let item = items.get(key);
    if (!item) {
      // Rows arrive in date order, so the first row's date is the first day the item is needed.
      item = { key, name: row.name, unit: row.unit, quantity: null, section: row.section, recipes: [], day: row.date ?? null };
      items.set(key, item);
    }
    if (row.quantity != null) item.quantity = (item.quantity ?? 0) + row.quantity;
    if (!item.recipes.includes(row.recipe_title)) item.recipes.push(row.recipe_title);
  }
  return [...items.values()].sort(
    (a, b) => SECTIONS.indexOf(a.section) - SECTIONS.indexOf(b.section) || a.name.localeCompare(b.name),
  );
}
