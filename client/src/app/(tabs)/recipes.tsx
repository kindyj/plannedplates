import { router } from 'expo-router';
import { useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { Body, Button, Card, Heading, Loading, Notice, Screen, styles as ui } from '@/components/ui';
import { useLoad } from '@/hooks/use-load';
import { useTheme } from '@/hooks/use-theme';
import { api, type RecipeSummary } from '@/lib/api';

const loadRecipes = () => api<{ recipes: RecipeSummary[] }>('GET', '/recipes');

export default function RecipesScreen() {
  const theme = useTheme();
  const [search, setSearch] = useState('');
  const { data, error } = useLoad(loadRecipes);
  const words = search.trim().toLowerCase();
  const recipes = (data?.recipes ?? []).filter((r) => r.title.toLowerCase().includes(words));

  return (
    <Screen>
      <View style={ui.between}>
        <Heading>Recipes</Heading>
        <Button title="+ New" onPress={() => router.push('/recipe/new')} />
      </View>
      {(data?.recipes.length ?? 0) > 5 && (
        <TextInput
          accessibilityLabel="Search recipes"
          placeholder="Search recipes"
          placeholderTextColor={theme.muted}
          value={search}
          onChangeText={setSearch}
          style={[ui.input, { color: theme.text, backgroundColor: theme.card, borderColor: theme.line }]}
        />
      )}
      <Notice text={error} danger />
      {data === null && !error && <Loading />}
      {data?.recipes.length === 0 && (
        <Card>
          <Body>No recipes yet.</Body>
          <Body muted>Save the meals you cook often. Planning one adds its ingredients to the grocery list.</Body>
        </Card>
      )}
      {recipes.map((recipe) => (
        <Pressable key={recipe.id} accessibilityRole="link" onPress={() => router.push(`/recipe/${recipe.id}`)}>
          <Card style={styles.row}>
            <View style={ui.grow}>
              <Body>{recipe.title}</Body>
              {recipe.servings ? <Body muted>Serves {recipe.servings}</Body> : null}
            </View>
            {recipe.favorite && (
              <Text accessibilityLabel="Favorite" style={[styles.star, { color: theme.accent }]}>
                ★
              </Text>
            )}
          </Card>
        </Pressable>
      ))}
    </Screen>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  star: { fontSize: 22 },
});
