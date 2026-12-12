import { Link, type Href } from 'expo-router';
import { Fragment, type ReactNode } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { Body, Heading } from '@/components/ui';
import landing from '@/content/landing.json';
import privacy from '@/content/privacy.json';
import site from '@/content/site.json';
import terms from '@/content/terms.json';
import { useTheme } from '@/hooks/use-theme';

// The privacy policy, the terms and the landing page are written in
// client/src/content as these blocks. scripts/prerender.js writes the same
// files into the website's export as HTML, so a change made there shows in
// both.

// Text, or text with links in it. A link's href is an address in the app
// ("/privacy"), a web address, or "mailto:".
export type Rich = string | (string | { text: string; href: string })[];
export type Block = { h: string } | { p: Rich } | { list: Rich[] };
export type Doc = { title: string; description: string; updated: string; blocks: Block[] };

// "{contact}", "{operator}" and "{repository}" stand for the values in
// site.json, so each is changed in one place.
export function fill(text: string) {
  return text.replace(/\{(\w+)\}/g, (whole, key: string) => (site as Record<string, string>)[key] ?? whole);
}

// The browser tab's title at an address, as the exported pages have it.
export function pageTitle(pathname: string, signedIn: boolean) {
  if (pathname === '/' && !signedIn) return landing.title;
  if (pathname === '/privacy') return `${privacy.title} · PlannedPlates`;
  if (pathname === '/terms') return `${terms.title} · PlannedPlates`;
  return 'PlannedPlates';
}

// The pieces of a Rich, for inside a Body.
export function RichText({ value }: { value: Rich }) {
  const theme = useTheme();
  const parts = typeof value === 'string' ? [value] : value;
  return parts.map((part, i) =>
    typeof part === 'string' ? (
      <Fragment key={i}>{fill(part)}</Fragment>
    ) : (
      <Link key={i} href={fill(part.href) as Href} style={{ color: theme.accent, textDecorationLine: 'underline' }}>
        {fill(part.text)}
      </Link>
    ),
  );
}

export function Subheading({ children }: { children: ReactNode }) {
  return (
    <Heading role="heading" aria-level={2} style={styles.subheading}>
      {children}
    </Heading>
  );
}

export function Bullets({ items }: { items: Rich[] }) {
  return (
    <View style={styles.list}>
      {items.map((item, i) => (
        <View key={i} style={styles.item}>
          <Body muted>•</Body>
          <Body style={styles.grow}>
            <RichText value={item} />
          </Body>
        </View>
      ))}
    </View>
  );
}

export function Document({ doc }: { doc: Doc }) {
  return (
    <>
      <View style={styles.top}>
        <Heading>{doc.title}</Heading>
        <Body muted>Last updated: {fill(doc.updated)}</Body>
      </View>
      {doc.blocks.map((block, i) =>
        'h' in block ? (
          <Subheading key={i}>{block.h}</Subheading>
        ) : 'p' in block ? (
          <Body key={i}>
            <RichText value={block.p} />
          </Body>
        ) : (
          <Bullets key={i} items={block.list} />
        ),
      )}
      <SiteLinks />
    </>
  );
}

// The links at the foot of the landing page, the documents, sign-in and the
// Account tab. The first goes back to the tabs screen when it is in the
// stack, rather than adding a second copy of it.
export function SiteLinks() {
  const theme = useTheme();
  const link = { color: theme.accent };
  return (
    <Text style={[styles.links, { color: theme.muted }]}>
      <Link href="/" dismissTo style={link}>
        PlannedPlates
      </Link>
      {'  ·  '}
      <Link href="/privacy" style={link}>
        Privacy policy
      </Link>
      {'  ·  '}
      <Link href="/terms" style={link}>
        Terms of use
      </Link>
      {'  ·  '}
      <Link href={site.repository as Href} style={link}>
        Source code
      </Link>
    </Text>
  );
}

const styles = StyleSheet.create({
  top: { gap: 4 },
  subheading: { fontSize: 22, lineHeight: 28, marginTop: 8 },
  list: { gap: 8 },
  item: { flexDirection: 'row', gap: 10 },
  grow: { flex: 1 },
  links: { fontSize: 15, lineHeight: 24, textAlign: 'center', paddingVertical: 16 },
});
