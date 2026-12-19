import {
  IMAGE_MIME_TYPES,
  MAX_ATTACHMENT_BYTES,
  MAX_ANSWER_LENGTH,
  MAX_ATTACHMENTS_PER_PROMPT,
  MAX_IMAGE_BYTES,
  MAX_FILES_PER_PROMPT,
  MAX_IMAGES_PER_PROMPT,
  MAX_TEMPLATE_NAME_LENGTH,
  MAX_TEMPLATE_PROMPT_LENGTH,
  MAX_TEMPLATE_VARIABLE_LENGTH,
  MAX_TITLE_LENGTH,
  type ClientMessage,
} from '@omniscient/shared';
import { z } from 'zod';

const MAX_PROMPT_LENGTH = 200_000;

/** Base64 length of the largest image. */
const MAX_IMAGE_BASE64 = Math.ceil(MAX_IMAGE_BYTES / 3) * 4;

/** Base64 length of the largest attached file. */
const MAX_ATTACHMENT_BASE64 = Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4;

/**
 * Largest WebSocket message: a full prompt with every image, or one uploaded
 * file, plus margin. Images and files make it large; the server only listens
 * on 127.0.0.1.
 */
export const MAX_CLIENT_MESSAGE_BYTES =
  Math.max(
    MAX_IMAGES_PER_PROMPT * MAX_IMAGE_BASE64 + MAX_PROMPT_LENGTH * 4,
    MAX_ATTACHMENT_BASE64,
  ) +
  64 * 1024;

const uploadId = z.uuid();

const imageSchema = z.object({
  mimeType: z.enum(IMAGE_MIME_TYPES),
  data: z
    .string()
    .min(4)
    .max(MAX_IMAGE_BASE64)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/, 'Invalid base64'),
});

const promptSchema = z
  .object({
    type: z.literal('prompt'),
    text: z.string().max(MAX_PROMPT_LENGTH),
    images: z.array(imageSchema).max(MAX_IMAGES_PER_PROMPT).optional(),
    files: z.array(z.string().min(1).max(4096)).max(MAX_FILES_PER_PROMPT).optional(),
    attachments: z.array(uploadId).max(MAX_ATTACHMENTS_PER_PROMPT).optional(),
  })
  .refine(
    (m) => m.text.trim() !== '' || (m.images?.length ?? 0) > 0 || (m.attachments?.length ?? 0) > 0,
    'Empty prompt',
  );

const clientMessageSchema = z.discriminatedUnion('type', [
  promptSchema,
  z.object({ type: z.literal('cancel') }),
  z.object({
    type: z.literal('upload_file'),
    uploadId,
    name: z.string().min(1).max(255),
    mimeType: z.string().max(255),
    data: z
      .string()
      .max(MAX_ATTACHMENT_BASE64)
      .regex(/^[A-Za-z0-9+/]*={0,2}$/, 'Invalid base64'),
  }),
  z.object({ type: z.literal('discard_upload'), uploadId }),
  z.object({ type: z.literal('new_conversation'), cwd: z.string().min(1).max(4096).optional() }),
  z.object({
    type: z.literal('new_from_template'),
    templateId: z.string().min(1).max(200),
    values: z
      .record(z.string().max(100), z.string().max(MAX_TEMPLATE_VARIABLE_LENGTH))
      .refine((values) => Object.keys(values).length <= 50, 'Too many values'),
  }),
  z.object({ type: z.literal('list_templates') }),
  z.object({
    type: z.literal('save_template'),
    template: z.object({
      id: z.string().min(1).max(200).optional(),
      name: z.string().max(MAX_TEMPLATE_NAME_LENGTH),
      prompt: z.string().max(MAX_TEMPLATE_PROMPT_LENGTH),
      cwd: z.string().max(4096).optional(),
      title: z
        .string()
        .max(MAX_TITLE_LENGTH * 2)
        .optional(),
    }),
  }),
  z.object({
    type: z.literal('question_response'),
    requestId: z.string().min(1).max(200),
    answer: z.discriminatedUnion('action', [
      z.object({ action: z.literal('decline') }),
      z.object({
        action: z.literal('accept'),
        values: z
          .record(
            z.string().max(200),
            z.union([
              z.string().max(MAX_ANSWER_LENGTH),
              z.number(),
              z.boolean(),
              z.array(z.string().max(1000)).max(200),
            ]),
          )
          .refine((values) => Object.keys(values).length <= 100, 'Too many values'),
      }),
    ]),
  }),
  z.object({ type: z.literal('delete_template'), templateId: z.string().min(1).max(200) }),
  z.object({ type: z.literal('list_past_sessions') }),
  z.object({
    type: z.literal('rename_conversation'),
    conversationId: z.string().min(1).max(200),
    title: z.string().max(1000),
  }),
  z.object({ type: z.literal('search_files'), query: z.string().max(200) }),
  z.object({ type: z.literal('resume_session'), sessionId: z.string().min(1).max(200) }),
  z.object({
    type: z.literal('list_directories'),
    path: z.string().max(4096),
    hidden: z.boolean().optional(),
  }),
  z.object({ type: z.literal('open_conversation'), conversationId: z.string().min(1).max(100) }),
  z.object({ type: z.literal('close_conversation'), conversationId: z.string().min(1).max(100) }),
  z.object({ type: z.literal('refresh_maps') }),
  z.object({ type: z.literal('update_map'), project: z.string().min(1).max(200) }),
  z.object({
    type: z.literal('permission_response'),
    requestId: z.string().min(1).max(100),
    optionId: z.string().min(1).max(200).nullable(),
  }),
  z.object({
    type: z.literal('set_setting'),
    settingId: z.string().min(1).max(200),
    value: z.string().min(1).max(500),
  }),
]);

/** Parses and validates a raw WebSocket message; returns null if invalid. */
export function parseClientMessage(raw: string): ClientMessage | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  const result = clientMessageSchema.safeParse(data);
  return result.success ? result.data : null;
}
