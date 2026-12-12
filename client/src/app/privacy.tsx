import { Document, type Doc } from '@/components/document';
import { Screen } from '@/components/ui';
import privacy from '@/content/privacy.json';

export default function PrivacyScreen() {
  return (
    <Screen>
      <Document doc={privacy as Doc} />
    </Screen>
  );
}
