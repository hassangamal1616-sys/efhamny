// @ts-nocheck
import cors from 'cors';
import dotenv from 'dotenv';
import express, { type Request, type Response } from 'express';
import { PrismaClient } from '@prisma/client';

dotenv.config();

const app = express();
const prisma = new PrismaClient();
const port = Number(process.env.PORT ?? 4000);

const AI_PROVIDER = process.env.AI_PROVIDER ?? 'openai';
const OPENAI_API_KEY = process.env.OPENAI_API_KEY ?? '';
const OPENAI_MODEL = process.env.OPENAI_MODEL ?? 'gpt-4o-mini';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY ?? '';

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function getAiConfigError() {
  return {
    error: 'AI tutor is not configured on the server.',
    details: 'Set OPENAI_API_KEY or GEMINI_API_KEY in the backend environment before using the tutor chat.',
    requiredConfig: ['OPENAI_API_KEY', 'GEMINI_API_KEY'],
    provider: AI_PROVIDER,
  };
}

async function fetchOpenAiResponse(message: string, context: { grade: string; subject: string; lesson: string }) {
  const response = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${OPENAI_API_KEY}`,
    },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      temperature: 0.4,
      messages: [
        {
          role: 'system',
          content: `You are EFHAMNY's AI tutor for Egyptian students. Explain in Arabic, step by step, in a friendly tone. Keep the answer clear and age-appropriate. Context: grade=${context.grade}, subject=${context.subject}, lesson=${context.lesson}.`,
        },
        { role: 'user', content: message },
      ],
    }),
  });

  if (!response.ok) {
    const errorPayload = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
    throw new Error(errorPayload?.error?.message ?? 'OpenAI API request failed.');
  }

  const payload = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };

  const text = payload.choices?.[0]?.message?.content?.trim();
  if (!text) {
    throw new Error('AI provider responded without a valid message.');
  }

  return text;
}

async function fetchGeminiResponse(message: string, context: { grade: string; subject: string; lesson: string }) {
  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${GEMINI_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: `You are EFHAMNY's AI tutor. Answer in Arabic step by step for a student. Context: grade=${context.grade}, subject=${context.subject}, lesson=${context.lesson}. Question: ${message}`,
              },
            ],
          },
        ],
      }),
    },
  );

  if (!response.ok) {
    const errorPayload = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
    throw new Error(errorPayload?.error?.message ?? 'Gemini API request failed.');
  }

  const payload = (await response.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };

  const text = payload.candidates?.[0]?.content?.parts?.map((part) => part.text ?? '').join('')?.trim();
  if (!text) {
    throw new Error('Gemini provider responded without a valid message.');
  }

  return text;
}

const allowedOrigins = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
  process.env.CLIENT_URL,
].filter((value): value is string => Boolean(value));

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
        return;
      }

      callback(new Error(`CORS blocked for origin: ${origin}`));
    },
    credentials: true,
  }),
);
app.use(express.json());

app.get('/', (_req, res) => {
  res.json({
    app: 'EFHAMNY API',
    status: 'running',
  });
});

app.get('/api/health', async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({
      status: 'ok',
      service: 'efhamny-server',
      database: 'sqlite',
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error('Health check failed:', error);
    res.status(500).json({
      status: 'error',
      service: 'efhamny-server',
      message: 'Database health check failed.',
    });
  }
});

app.get('/api/dashboard', async (_req, res) => {
  try {
    const [studentCount, conversationCount, messageCount, lessonCount] = await Promise.all([
      prisma.student.count(),
      prisma.conversation.count(),
      prisma.message.count(),
      prisma.lesson.count(),
    ]);

    res.json({
      counts: {
        students: studentCount,
        conversations: conversationCount,
        messages: messageCount,
        lessons: lessonCount,
      },
    });
  } catch (error) {
    console.error('Dashboard fetch failed:', error);
    res.status(500).json({
      error: 'Unable to load dashboard metrics.',
    });
  }
});

app.get('/api/conversations', async (_req, res) => {
  const conversations = await prisma.conversation.findMany({
    orderBy: { updatedAt: 'desc' },
    include: {
      lesson: true,
      subject: true,
      grade: true,
    },
  });

  res.json({
    conversations: conversations.map(
      (conversation: {
        id: number;
        title: string;
        grade?: { name?: string | null } | null;
        subject?: { name?: string | null } | null;
        lesson?: { title?: string | null } | null;
        updatedAt: Date;
      }) => ({
        id: conversation.id,
        title: conversation.title ?? 'محادثة جديدة',
        grade: conversation.grade?.name ?? 'غير محدد',
        subject: conversation.subject?.name ?? 'غير محدد',
        lesson: conversation.lesson?.title ?? 'غير محدد',
        updatedAt: conversation.updatedAt.toISOString(),
      }),
    ),
  });
});

app.patch('/api/conversations/:id', async (req: Request, res: Response) => {
  const conversationId = Number(req.params.id);
  const title = isNonEmptyString(req.body?.title) ? req.body.title.trim() : '';

  if (!Number.isInteger(conversationId) || conversationId <= 0) {
    return res.status(400).json({ error: 'Conversation ID is invalid.' });
  }

  if (!title) {
    return res.status(400).json({ error: 'A valid conversation title is required.' });
  }

  const updatedConversation = await prisma.conversation.update({
    where: { id: conversationId },
    data: { title },
  });

  return res.json({ conversation: { id: updatedConversation.id, title: updatedConversation.title } });
});

app.delete('/api/conversations/:id', async (req: Request, res: Response) => {
  const conversationId = Number(req.params.id);

  if (!Number.isInteger(conversationId) || conversationId <= 0) {
    return res.status(400).json({ error: 'Conversation ID is invalid.' });
  }

  await prisma.message.deleteMany({ where: { conversationId } });
  await prisma.conversation.delete({ where: { id: conversationId } });

  return res.status(204).send();
});

app.get('/api/conversations/:id/messages', async (req, res) => {
  const conversationId = Number(req.params.id);
  if (!Number.isInteger(conversationId)) {
    return res.status(400).json({ error: 'Conversation ID is invalid.' });
  }

  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
    include: { messages: true },
  });

  if (!conversation) {
    return res.status(404).json({ error: 'Conversation not found.' });
  }

  return res.json({
    messages: conversation.messages.map(
      (message: {
        id: number;
        role: string;
        content: string;
        createdAt: Date;
      }) => ({
        id: message.id.toString(),
        role: message.role,
        content: message.content,
        createdAt: message.createdAt.toISOString(),
      }),
    ),
  });
});

app.post('/api/conversations', async (req: Request, res: Response) => {
  const { studentName, grade, subject, lesson, title } = req.body ?? {};
  const safeStudentName = isNonEmptyString(studentName) ? studentName.trim() : 'Student';
  const safeGrade = isNonEmptyString(grade) ? grade.trim() : 'غير محدد';
  const safeSubject = isNonEmptyString(subject) ? subject.trim() : 'غير محدد';
  const safeLesson = isNonEmptyString(lesson) ? lesson.trim() : 'غير محدد';
  const safeTitle = isNonEmptyString(title) ? title.trim() : `${safeSubject} • ${safeLesson}`;

  const student = await prisma.student.create({
    data: {
      name: safeStudentName,
      grade: safeGrade,
    },
  });

  const conversation = await prisma.conversation.create({
    data: {
      title: safeTitle,
      student: { connect: { id: student.id } },
      grade: { create: { name: safeGrade } },
      subject: { create: { name: safeSubject } },
      lesson: {
        create: {
          title: safeLesson,
          description: 'تم إنشاء هذا الدرس مباشرة من جلسة المتعلم.',
        },
      },
    },
    include: {
      grade: true,
      subject: true,
      lesson: true,
    },
  });

  res.status(201).json({
    conversation: {
      id: conversation.id,
      title: conversation.title,
      grade: conversation.grade?.name ?? safeGrade,
      subject: conversation.subject?.name ?? safeSubject,
      lesson: conversation.lesson?.title ?? safeLesson,
    },
  });
});

app.post('/api/uploads', async (req: Request, res: Response) => {
  const { fileName, mimeType, content, kind } = req.body ?? {};
  const safeFileName = isNonEmptyString(fileName) ? fileName.trim() : 'upload';
  const safeMimeType = isNonEmptyString(mimeType) ? mimeType.trim() : 'application/octet-stream';
  const safeKind = isNonEmptyString(kind) ? kind.trim() : 'file';

  if (!isNonEmptyString(content)) {
    return res.status(400).json({ error: 'Uploaded content is required.' });
  }

  const size = Buffer.byteLength(String(content), 'base64');

  return res.status(201).json({
    upload: {
      id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
      fileName: safeFileName,
      mimeType: safeMimeType,
      kind: safeKind,
      size,
    },
  });
});

app.post('/api/tutor', async (req: Request, res: Response) => {
  const { grade, subject, lesson, message, conversationId, attachments } = req.body ?? {};
  const trimmedMessage = isNonEmptyString(message) ? message.trim() : '';
  const trimmedGrade = isNonEmptyString(grade) ? grade.trim() : 'غير محدد';
  const trimmedSubject = isNonEmptyString(subject) ? subject.trim() : 'غير محدد';
  const trimmedLesson = isNonEmptyString(lesson) ? lesson.trim() : 'غير محدد';
  const uploadedFiles = Array.isArray(attachments) ? attachments : [];

  if (!trimmedMessage) {
    return res.status(400).json({ error: 'يرجى كتابة سؤال قبل إرسال الرسالة.' });
  }

  let existingConversationId = Number(conversationId);
  let conversation = null;

  if (Number.isInteger(existingConversationId) && existingConversationId > 0) {
    conversation = await prisma.conversation.findUnique({
      where: { id: existingConversationId },
    });
  }

  if (!conversation) {
    const student = await prisma.student.create({
      data: {
        name: 'Student',
        grade: trimmedGrade,
      },
    });

    conversation = await prisma.conversation.create({
      data: {
        title: `${trimmedSubject} • ${trimmedLesson}`,
        student: { connect: { id: student.id } },
        grade: { create: { name: trimmedGrade } },
        subject: { create: { name: trimmedSubject } },
        lesson: {
          create: {
            title: trimmedLesson,
            description: 'تم إنشاء هذا الدرس من خلال محادثة المعلم الذكي.',
          },
        },
      },
    });
    existingConversationId = conversation.id;
  }

  await prisma.message.create({
    data: {
      conversationId: existingConversationId,
      role: 'user',
      content: uploadedFiles.length > 0
        ? `${trimmedMessage}\n\nمرفقات: ${uploadedFiles.map((attachment: { fileName?: string }) => attachment?.fileName ?? 'ملف').join(', ')}`
        : trimmedMessage,
    },
  });

  const aiConfigError = getAiConfigError();
  if (!OPENAI_API_KEY && !GEMINI_API_KEY) {
    return res.status(503).json({
      ...aiConfigError,
      message: 'No AI provider is configured. The tutor endpoint is ready, but the system still needs an API key.',
    });
  }

  try {
    let responseText = '';

    if (AI_PROVIDER === 'gemini' && GEMINI_API_KEY) {
      responseText = await fetchGeminiResponse(trimmedMessage, {
        grade: trimmedGrade,
        subject: trimmedSubject,
        lesson: trimmedLesson,
      });
    } else if (OPENAI_API_KEY) {
      responseText = await fetchOpenAiResponse(trimmedMessage, {
        grade: trimmedGrade,
        subject: trimmedSubject,
        lesson: trimmedLesson,
      });
    } else {
      return res.status(503).json({
        ...aiConfigError,
        message: 'The selected AI provider is configured, but no valid API key is present.',
      });
    }

    const assistantMessage = await prisma.message.create({
      data: {
        conversationId: existingConversationId,
        role: 'assistant',
        content: responseText,
      },
    });

    await prisma.conversation.update({
      where: { id: existingConversationId },
      data: {
        updatedAt: new Date(),
      },
    });

    return res.json({
      conversation: { id: existingConversationId },
      message: {
        id: assistantMessage.id.toString(),
        content: assistantMessage.content,
        createdAt: assistantMessage.createdAt.toISOString(),
      },
    });
  } catch (error) {
    console.error('Tutor request failed:', error);
    return res.status(502).json({
      error: 'The tutor service failed to respond. Please verify the provider configuration and API key.',
    });
  }
});

app.listen(port, () => {
  console.log(`EFHAMNY server is running on http://localhost:${port}`);
});
