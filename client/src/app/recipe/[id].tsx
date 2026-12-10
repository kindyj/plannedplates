import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { View } from 'react-native';

import { Body, Button, Card, Check, confirm, Field, Heading, Label, Loading, Notice, Screen, styles as ui } from '@/components/ui';
import { api, ApiError, formatIngredient, type Recipe } from '@/lib/api';
import { leave } from '@/lib/nav';

type Draft = { title: string; servings: string; ingredients: string; steps: string; notes: string; favorite: boolean };

const EMPTY: Draft = { title: '', servings: '', ingredients: '', steps: '', notes: '', favorite: false };

const toDraft = (recipe: Recipe): Draft => ({
  title: recipe.title,
  servings: recipe.servings ? String(recipe.servings) : '',
  ingredients: recipe.ingredients.map(formatIngredient).join('\n'),
  steps: recipe.steps,
  notes: recipe.notes,
  favorite: recipe.favorite,
});

export default function RecipeScreen() {
  // title and entry arrive from a typed meal on the plan that is being made
  // into a recipe: the recipe starts with that name and the meal is linked to it.
  const { id, title, entry } = useLocalSearchParams<{ id: string; title?: string; entry?: string }>();
  const isNew = id === 'new';
  const [recipe, setRecipe] = useState<Recipe | null>(null);
  const [draft, setDraft] = useState<Draft | null>(isNew ? { ...EMPTY, title: title ?? '' } : null);
  // The recipe a first Save created, kept so that a second Save after a failed
  // link to the planned meal does not create it again.
  const [createdId, setCreatedId] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (isNew) return;
    api<{ recipe: Recipe }>('GET', `/recipes/${id}`)
      .then((result) => setRecipe(result.recipe))
      .catch((err) => setProblem(err.message));
  }, [id, isNew]);

  const set = (change: Partial<Draft>) => setDraft((d) => ({ ...d!, ...change }));

  async function save() {
    if (!draft) return;
    setBusy(true);
    setProblem(null);
    const servings = parseInt(draft.servings, 10);
    const body = {
      title: draft.title,
      servings: Number.isFinite(servings) ? servings : null,
      ingredients_text: draft.ingredients,
      steps: draft.steps,
      notes: draft.notes,
      favorite: draft.favorite,
    };
    try {
      if (isNew) {
        // A Save after a failed link writes to the recipe the first Save created.
        const saved = createdId == null ? await api<{ recipe: Recipe }>('POST', '/recipes', body) : await api<{ recipe: Recipe }>('PUT', `/recipes/${createdId}`, body);
        const newId = saved.recipe.id;
        setCreatedId(newId);
        if (entry && /^\d+$/.test(entry)) {
          // A planned meal removed meanwhile is no reason to keep the recipe from saving.
          await api('PUT', `/plan/${entry}/recipe`, { recipe_id: newId }).catch((err) => {
            if (!(err instanceof ApiError && err.status === 404)) throw err;
          });
        }
        router.replace(`/recipe/${newId}`);
        return;
      }
      setRecipe((await api<{ recipe: Recipe }>('PUT', `/recipes/${id}`, body)).recipe);
      setDraft(null);
    } catch (err) {
      setProblem((err as Error).message);
    }
    setBusy(false);
  }

  async function remove() {
    const ok = await confirm('Delete this recipe?', 'Meals already planned keep their name and go on the grocery list as one item.', 'Delete');
    if (!ok) return;
    try {
      await api('DELETE', `/recipes/${id}`);
      leave('/recipes');
    } catch (err) {
      setProblem((err as Error).message);
    }
  }

  if (draft) {
    return (
      <Screen>
        <Stack.Screen options={{ title: isNew ? 'New recipe' : 'Edit recipe' }} />
        <Field label="Name" value={draft.title} onChangeText={(title) => set({ title })} maxLength={120} autoFocus={isNew} />
        <Field
          label="Serves"
          value={draft.servings}
          onChangeText={(servings) => set({ servings })}
          keyboardType="number-pad"
          inputMode="numeric"
          maxLength={3}
        />
        <Field
          label="Ingredients, one per line"
          placeholder={'1 lb ground beef\n8 tortillas\n2 limes'}
          value={draft.ingredients}
          onChangeText={(ingredients) => set({ ingredients })}
          multiline
          autoCapitalize="none"
        />
        <Field label="Steps" value={draft.steps} onChangeText={(steps) => set({ steps })} multiline />
        <Field label="Notes" value={draft.notes} onChangeText={(notes) => set({ notes })} multiline maxLength={2000} />
        <Check label="Favorite" detail="Shown first, and used to guide meal suggestions" checked={draft.favorite} onPress={() => set({ favorite: !draft.favorite })} />
        <Notice text={problem} danger />
        <Button title="Save" busy={busy} disabled={!draft.title.trim()} onPress={save} />
        {!isNew && <Button title="Cancel" kind="quiet" onPress={() => setDraft(null)} />}
      </Screen>
    );
  }

  if (!recipe) {
    return <Screen>{problem ? <Notice text={problem} danger /> : <Loading />}</Screen>;
  }

  return (
    <Screen>
      <Stack.Screen options={{ title: '' }} />
      <View>
        <Heading>
          {recipe.favorite ? '★ ' : ''}
          {recipe.title}
        </Heading>
        {recipe.servings ? <Body muted>Serves {recipe.servings}</Body> : null}
      </View>
      <Card>
        <Label>Ingredients</Label>
        {recipe.ingredients.length === 0 && <Body muted>None listed</Body>}
        {recipe.ingredients.map((ingredient, i) => (
          <Body key={i}>{formatIngredient(ingredient)}</Body>
        ))}
      </Card>
      {recipe.steps ? (
        <Card>
          <Label>Steps</Label>
          {recipe.steps.split('\n').filter(Boolean).map((step, i) => (
            <View key={i} style={[ui.row, { alignItems: 'flex-start' }]}>
              <Body muted>{i + 1}.</Body>
              <Body style={ui.grow}>{step}</Body>
            </View>
          ))}
        </Card>
      ) : null}
      {recipe.notes ? (
        <Card>
          <Label>Notes</Label>
          <Body>{recipe.notes}</Body>
        </Card>
      ) : null}
      <Notice text={problem} danger />
      <Button title="Edit" kind="quiet" onPress={() => setDraft(toDraft(recipe))} />
      <Button title="Delete" kind="danger" onPress={remove} />
    </Screen>
  );
}
