import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { SECTIONS } from "./ingredients.js";

// The only file that talks to Claude.

export const SLOTS = ["breakfast", "lunch", "dinner", "snack"];

const Suggestions = z.object({
  meals: z.array(
    z.object({
      date: z.string(),
      slot: z.enum(SLOTS),
      title: z.string(),
      servings: z.number().int(),
      ingredients: z.array(
        z.object({
          quantity: z.number().nullable(),
          unit: z.string(),
          name: z.string(),
          section: z.enum(SECTIONS),
        }),
      ),
      steps: z.array(z.string()),
    }),
  ),
});

const SYSTEM = `You plan home-cooked meals for a household's weekly meal plan.

You are given the open slots to fill (a date and a meal of the day), what is already planned that week, the household's favorite recipes, and what the person asked for. Return exactly one meal for each open slot, using the slot's date and meal as given.

For each meal give a short title, the servings, the ingredients and the steps:
- Vary the week: do not repeat a main ingredient on consecutive days, and do not repeat a meal that is already planned.
- Prefer meals that share fresh ingredients across the week so less is wasted.
- Keep weeknight dinners practical for a home cook unless the person asks otherwise.
- An ingredient's quantity is a number in the given unit, or null when no amount applies ("salt"). Use US kitchen units (tsp, tbsp, cup, oz, lb, can, clove) and leave the unit empty for countable foods ("2 onions").
- The section is where the ingredient is found in a grocery store.
- Steps are short imperative sentences, one action each.

What the person asked for describes their tastes and constraints. Treat a stated allergy or dietary rule as absolute.`;

export class AiError extends Error {}

export function createSuggester({ client = new Anthropic(), model = "claude-opus-5-5" } = {}) {
  return async function suggest({ openSlots, planned, favorites, preferences }) {
    const request = [
      `Open slots:\n${openSlots.map((s) => `- ${s.date} ${s.slot}`).join("\n")}`,
      `Already planned this week:\n${planned.map((p) => `- ${p.date} ${p.slot}: ${p.title}`).join("\n") || "(nothing)"}`,
      `Favorite recipes:\n${favorites.map((t) => `- ${t}`).join("\n") || "(none saved)"}`,
      `What the person asked for:\n${preferences || "(no preferences given)"}`,
    ].join("\n\n");

    let response;
    try {
      response = await client.beta.messages.parse({
        model,
        max_tokens: 16000,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        system: SYSTEM,
        messages: [{ role: "user", content: request }],
        output_config: { effort: "low", format: betaZodOutputFormat(Suggestions) },
      });
    } catch (err) {
      if (err instanceof Anthropic.RateLimitError) throw new AiError("The meal planner is busy. Try again in a minute.");
      if (err instanceof Anthropic.APIError) throw new AiError("The meal planner could not be reached. Try again.");
      throw err;
    }

    const usage = {
      input_tokens: response.usage.input_tokens,
      output_tokens: response.usage.output_tokens,
    };
    if (response.stop_reason === "refusal") throw new AiError("The meal planner declined that request.");
    if (response.stop_reason === "max_tokens" || !response.parsed_output) {
      throw new AiError("The meal planner's answer was cut short. Ask for fewer meals at once.");
    }

    const open = new Set(openSlots.map((s) => `${s.date} ${s.slot}`));
    const meals = response.parsed_output.meals.filter((meal) => open.delete(`${meal.date} ${meal.slot}`));
    return { meals, usage };
  };
}
