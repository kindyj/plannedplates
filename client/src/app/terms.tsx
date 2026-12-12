import { Document, type Doc } from '@/components/document';
import { Screen } from '@/components/ui';
import terms from '@/content/terms.json';

export default function TermsScreen() {
  return (
    <Screen>
      <Document doc={terms as Doc} />
    </Screen>
  );
}
