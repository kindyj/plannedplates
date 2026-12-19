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

// Foods bought by these names, read by the same last-word and meat-first rules.
// Each is a food only when the name is not also a preserved, dried, ground,
// candied or prepared form of it ("pumpkin seeds", "mango chutney", "crab
// cakes", "split peas"); such a name is read as it was before these words.
const FOOD_WORDS = {
  produce:
    "grape grapes strawberry strawberries blueberry blueberries cherry cherries peach peaches pear plum pineapple mango kiwi watermelon cantaloupe grapefruit clementine shallot yam jalapeno arugula chard greens sprout pumpkin eggplant asparagus peas beet radish radishes turnip parsnip leek artichoke okra mint dill thyme rosemary sage oregano chive chives tarragon lemongrass watercress frisee mache gai kohlrabi jicama celeriac daikon microgreens choy choi bokchoy",
  meat: "salami prosciutto pepperoni chorizo brisket cod tilapia halibut trout catfish scallop crab lobster mussel clam",
  dairy: "feta ricotta brie gruyere provolone",
  bakery: "naan croissant ciabatta brioche",
};
const FOOD_BY_WORD = new Map(
  Object.entries(FOOD_WORDS).flatMap(([section, words]) => words.split(" ").map((w) => [w, section])),
);
const PREPARED_WORDS = new Set(
  "seed seeds puree pie filling chocolate chip chips candy candies maraschino cake cakes chowder bisque pickle pickles pickled jam jelly preserves chutney salsa juice extract tea syrup sugar split eyed ground rubbed weed pigeon muffin muffins cola soda cobbler candied jarred honey noodles hearts marinated crushed fried crispy spice".split(" "),
);

// Two-word names whose words alone are not a food ("green", "hot", "spring"),
// or that hold a meat word and are not meat ("crab apple").
const PHRASE_SECTIONS = new Map([
  ["green beans", "produce"],
  ["green bean", "produce"],
  ["spring mix", "produce"],
  ["hot dogs", "meat"],
  ["crab apple", "produce"],
  ["crab apples", "produce"],
  ["english muffins", "bakery"],
  ["english muffin", "bakery"],
]);

// Fennel is a vegetable, but its seeds and ground form are spices. A name with
// one of these words in it is read as it was before fennel was a produce word.
const SPICE_FORM_WORDS = new Set(["seed", "seeds", "ground", "pollen"]);

function singular(word) {
  if (word.endsWith("ies")) return word;
  if (word.endsWith("oes")) return word.slice(0, -2);
  return word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;
}

// Best guess at the store section from the ingredient's name. "frozen" wins
// over the food it describes; canned, dried and soup names are shelved in the
// pantry. Otherwise a meat word decides, because a dish named for a meat is
// bought as that meat ("chicken and broccoli", "lemon chicken"); with no meat
// word, the last word that names a food decides, because the last word is what
// is bought ("garlic bread" is bread, "corn tortillas" are tortillas).
export function guessSection(name) {
  const words = name.toLowerCase().match(/[a-z]+/g) ?? [];
  if (words.includes("frozen")) return "frozen";
  if (words.some((w) => ["canned", "dried", "powder", "sauce", "soup", "paste", "broth", "stock", "oil"].includes(w))) {
    return "pantry";
  }
  const spiced = words.includes("fennel") && words.some((w) => SPICE_FORM_WORDS.has(w));
  // A phrase's own words ("english muffins") do not make a name prepared.
  const phraseAt = words.map((word, i) => PHRASE_SECTIONS.get(`${word} ${words[i + 1]}`));
  const inPhrase = (i) => phraseAt[i] !== undefined || phraseAt[i - 1] !== undefined;
  const prepared = words.some((w, i) => PREPARED_WORDS.has(w) && !inPhrase(i));
  const sections = [];
  words.forEach((word, i) => {
    if (spiced && word === "fennel") return;
    const section =
      SECTION_BY_WORD.get(word) ??
      SECTION_BY_WORD.get(singular(word)) ??
      (prepared ? undefined : (FOOD_BY_WORD.get(word) ?? FOOD_BY_WORD.get(singular(word))));
    // A phrase is placed where it starts, so the last word still decides.
    const phrase = prepared ? undefined : phraseAt[i];
    if (phrase) sections.push(phrase);
    else if (section) sections.push(section);
  });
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
  return { quantity, unit: unit && rest.length ? unit : "", name, section: guessSection(name) };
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
// What every kitchen is taken to have, and the words that only say which kind:
// "olive oil" and "black pepper" are staples, "bell pepper" and "olives" are food.
const STAPLES = new Set(["salt", "pepper", "oil", "water"]);
const STAPLE_KINDS = new Set(["kosher", "sea", "table", "black", "white", "olive", "vegetable", "canola", "cooking"]);
// A color tells two foods apart but does not name one: "black beans" should
// not find "black olives".
const COLORS = new Set(["black", "white", "red", "green", "yellow"]);

// The words of one item that name its food. None for a staple, which is
// told by the word as written: "pepper" is the spice, "peppers" are food.
function foodWords(item) {
  const words = (item.toLowerCase().match(/\p{L}{3,}/gu) ?? []).filter((word) => !NOT_A_FOOD.has(singular(word)));
  const staple = words.some((word) => STAPLES.has(word)) && words.every((word) => STAPLES.has(word) || STAPLE_KINDS.has(word));
  return staple ? [] : words.map(singular).filter((word) => !COLORS.has(word));
}

// The ids of the recipes that use something the person listed as on hand,
// those with the largest share of their food on hand first. Each recipe is its
// `id` and the `names` of its ingredients, matched by the words of the names,
// so "chicken" finds "chicken thighs". Staples count neither for nor against.
export function recipesUsing(onHand, recipes) {
  const have = new Set(onHand.split(/[\n,;]+/).flatMap(foodWords));
  return recipes
    .map((recipe) => {
      const foods = recipe.names.map(foodWords).filter((words) => words.length > 0);
      const used = foods.filter((words) => words.some((word) => have.has(word))).length;
      return { id: recipe.id, used, share: used / foods.length };
    })
    .filter((match) => match.used > 0)
    .sort((a, b) => b.share - a.share || b.used - a.used)
    .map((match) => match.id);
}

// A saved recipe as the meal planner is shown it, its ingredients numbered.
export function savedRecipeText(recipe, number) {
  const rows = recipe.ingredients.map((row, i) => `${i + 1}. ${ingredientLabel(row)}`);
  return [`Recipe ${number}: ${recipe.title}`, ...(rows.length > 0 ? rows : ["(no ingredients listed)"])].join("\n");
}

// The recipes, in the order given, whose text together fits in `room`
// characters. One too long to fit is passed over.
export function recipesThatFit(recipes, room) {
  const chosen = [];
  let left = room;
  for (const recipe of recipes) {
    const size = savedRecipeText(recipe, recipes.length).length;
    if (size > left) continue;
    left -= size;
    chosen.push(recipe);
  }
  return chosen;
}

// Combines the ingredients of every planned recipe into one list. Lines with
// the same name and unit are added together; a line with no quantity keeps the
// item on the list without a number.
export function buildGroceryList(rows) {
  const items = new Map();
  for (const row of rows) {
    const key = groceryKey(row.name, row.unit);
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
