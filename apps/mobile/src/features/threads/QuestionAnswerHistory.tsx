import type {
  EnvironmentId,
  ThreadId,
  TurnItemId,
  UserInputAttachmentAnswerPayload,
  UserInputAttachments,
} from "@t3tools/contracts";
import { Image } from "expo-image";
import { Pressable, View } from "react-native";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { getQuestionAnswerText } from "@t3tools/client-runtime/work-log/user-input";
import { AppText as Text } from "../../components/ui/AppText";
import { assetImageSource } from "../../lib/assetImageSource";
import { useAssetUrl } from "../../state/assets";
import { useTranslatedQuestionAnswer } from "./ThreadTranslation";

function AnswerFile(props: {
  environmentId: EnvironmentId;
  attachment: UserInputAttachments[string][number];
}) {
  const resource = { _tag: "attachment", attachmentId: props.attachment.id } as const;
  const url = useAssetUrl(props.environmentId, resource);
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={props.attachment.name}
      disabled={!url}
      onPress={() => {
        if (url) void tryOpenExternalUrl(url);
      }}
      className="gap-1"
    >
      {props.attachment.type === "image" && url ? (
        <Image
          source={assetImageSource(props.environmentId, resource, url)}
          cachePolicy="memory-disk"
          style={{ width: 160, height: 96 }}
          contentFit="contain"
        />
      ) : null}
      <Text className="text-sm text-foreground underline">{props.attachment.name}</Text>
    </Pressable>
  );
}

export function QuestionAnswerHistory(props: {
  environmentId: EnvironmentId;
  threadId?: ThreadId;
  itemId?: TurnItemId;
  answer: UserInputAttachmentAnswerPayload;
}) {
  const translated = useTranslatedQuestionAnswer(
    props.threadId ? { environmentId: props.environmentId, threadId: props.threadId } : null,
    props.itemId,
    props.answer,
  );
  const shown = translated.answer;
  return (
    <View className="gap-2">
      {[
        ...new Set([
          ...Object.keys(shown.questionTextById ?? {}),
          ...Object.keys(shown.answers),
          ...Object.keys(shown.attachmentsByQuestionId),
        ]),
      ].map((questionId) => (
        <View key={questionId} className="gap-1">
          {shown.questionTextById?.[questionId] ? (
            <Text className="text-sm text-foreground-muted">
              {shown.questionTextById[questionId]}
            </Text>
          ) : null}
          {getQuestionAnswerText(shown.answers[questionId]) ? (
            <Text className="ml-3 text-sm text-foreground-muted">
              {getQuestionAnswerText(shown.answers[questionId])}
            </Text>
          ) : null}
          {(shown.attachmentsByQuestionId[questionId] ?? []).map((attachment) => (
            <AnswerFile
              key={attachment.id}
              environmentId={props.environmentId}
              attachment={attachment}
            />
          ))}
        </View>
      ))}
      {translated.action}
    </View>
  );
}
