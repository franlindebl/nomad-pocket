import { Stack } from 'expo-router';
import { useTranslation } from 'react-i18next';

import { useStackOptions } from '@/components/navigation';

export default function Layout() {
  const { t } = useTranslation();
  const { t: ta } = useTranslation('assistant');
  return (
    <Stack screenOptions={useStackOptions()}>
      <Stack.Screen name="index" options={{ title: t('tabs.assistant') }} />
      <Stack.Screen name="models" options={{ title: ta('models.title') }} />
      <Stack.Screen
        name="reply-language"
        options={{ title: ta('replyLanguage.title'), presentation: 'formSheet', sheetAllowedDetents: [0.75, 1], sheetGrabberVisible: true }}
      />
      <Stack.Screen
        name="conversations"
        options={{
          title: ta('conversations.title'),
          presentation: 'formSheet',
          sheetAllowedDetents: [0.6, 1],
          sheetGrabberVisible: true,
        }}
      />
    </Stack>
  );
}
