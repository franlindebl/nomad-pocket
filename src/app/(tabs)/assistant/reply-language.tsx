// Pick a persistent language without changing the app, the library or the active model.
import { router, Stack } from 'expo-router';
import { Check, X } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';

import { IconButton, ListGroup, ListRow, Screen, Text } from '@/components/ui';
import { useReplyOptions } from '@/features/assistant/useActiveModel';
import { useSettings } from '@/stores/settings';
import { space, useTheme } from '@/theme';

export default function ReplyLanguageScreen() {
  const { t } = useTranslation('assistant');
  const { t: tc } = useTranslation();
  const { colors } = useTheme();
  const { choices, selected } = useReplyOptions();
  const setLanguage = useSettings((s) => s.setAiReplyLanguage);

  return (
    <Screen contentStyle={{ gap: space.md }}>
      <Stack.Screen
        options={{ headerRight: () => <IconButton icon={X} variant="plain" accessibilityLabel={tc('actions.close')} onPress={() => router.back()} /> }}
      />
      <ListGroup>
        {choices.map((language) => (
          <ListRow
            key={language}
            testID={`reply-language-${language}`}
            title={t(`replyLanguage.${language}`)}
            subtitle={language === 'auto' ? t('replyLanguage.autoHint') : undefined}
            accessibilityRole="radio"
            accessibilityState={{ checked: selected === language }}
            trailing={selected === language ? <Check size={20} color={colors.accent} /> : null}
            onPress={() => {
              setLanguage(language);
              router.back();
            }}
          />
        ))}
      </ListGroup>
      <Text variant="footnote" color="textSecondary">
        {t('replyLanguage.note')}
      </Text>
    </Screen>
  );
}
