import cors from 'cors';
import dotenv from 'dotenv';
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import bcrypt from 'bcryptjs';
import multer from 'multer';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { PrismaClient } from '@prisma/client';
import { GoogleGenAI } from '@google/genai';
import { assessmentModeEvidence, getServerPolicyResponse, isTutorMode, learningSystemPrompt, type PolicyMode, type TutorMode } from './policy.js';

const serverDirectory = path.dirname(fileURLToPath(import.meta.url));
const serverEnvPath = path.resolve(serverDirectory, '../.env');

if (process.env.NODE_ENV !== 'test') {
  // Load server/.env first, then allow process environment variables to win.
  dotenv.config({ path: serverEnvPath });

  if (!process.env.GEMINI_API_KEY) {
    dotenv.config({ path: path.resolve(process.cwd(), 'server/.env') });
  }
}

const app = express();
const prisma = new PrismaClient();
const port = Number(process.env.PORT ?? 4000);
const isProduction = process.env.NODE_ENV === 'production';
const cookieName = 'efhamny_session';
const sessionDays = 30;
const aiRequestTimeoutMs = 60_000;

function asyncHandler(handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler {
  return (req, res, next) => {
    void handler(req, res, next).catch(next);
  };
}

const configuredOrigins = (process.env.CLIENT_URL ?? '').split(',').map((origin) => origin.trim()).filter(Boolean);
const allowedOrigins = new Set([...configuredOrigins, 'http://localhost:5173', 'http://127.0.0.1:5173', 'https://localhost']);
function isAllowedLanOrigin(origin: string) {
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    if (!['5173', '4173'].includes(url.port)) return false;
    const octets = url.hostname.split('.').map(Number);
    if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return false;
    const [a, b] = octets;
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  } catch {
    return false;
  }
}
app.use(cors({ origin: (origin, callback) => {
  if (!origin || allowedOrigins.has(origin) || isAllowedLanOrigin(origin)) return callback(null, true);
  const error = new Error('CORS blocked') as Error & { status: number };
  error.status = 403;
  callback(error);
}, credentials: true }));
app.use(express.json({ limit: '20mb' }));
app.use(cookieParser());
app.use(rateLimit({ windowMs: 15 * 60 * 1000, limit: 300, standardHeaders: true, legacyHeaders: false }));

const uploadDir = path.resolve(process.env.UPLOAD_DIR ?? path.join(process.cwd(), 'uploads'));
fs.mkdirSync(uploadDir, { recursive: true });
const upload = multer({ storage: multer.diskStorage({ destination: uploadDir, filename: (_req, file, cb) => cb(null, `${crypto.randomUUID()}-${file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_')}`) }), limits: { fileSize: 10 * 1024 * 1024 }, fileFilter: (_req, file, cb) => {
  const allowed = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf', 'text/plain', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'];
  cb(null, allowed.includes(file.mimetype));
} });

function clean(value: unknown) { return typeof value === 'string' ? value.trim() : ''; }
type AiProvider = 'groq' | 'gemini' | 'openai';
function isAiProvider(value: string): value is AiProvider { return value === 'groq' || value === 'gemini' || value === 'openai'; }
function createSearchSnippet(content: string, query: string) {
  const index = content.toLocaleLowerCase().indexOf(query.toLocaleLowerCase());
  if (index < 0) return content.slice(0, 120);
  const start = Math.max(0, index - 48);
  const end = Math.min(content.length, index + query.length + 72);
  return `${start > 0 ? '…' : ''}${content.slice(start, end)}${end < content.length ? '…' : ''}`;
}
function publicStudent(student: any) { return { id: student.id, name: student.name, email: student.email, educationalSystem: student.educationalSystem, educationalStage: student.educationalStage, grade: student.grade, track: student.track, academicYear: student.academicYear }; }

const auth = asyncHandler(async (req, res, next) => {
  const id = req.cookies?.[cookieName];
  if (!id) return res.status(401).json({ error: 'يرجى تسجيل الدخول.' });
  const session = await prisma.session.findUnique({ where: { id }, include: { student: true } });
  if (!session || session.expiresAt < new Date()) {
    if (session) await prisma.session.delete({ where: { id } }).catch(() => undefined);
    res.clearCookie(cookieName);
    return res.status(401).json({ error: 'انتهت الجلسة. يرجى تسجيل الدخول مرة أخرى.' });
  }
  (req as any).student = session.student;
  next();
});

function setSession(res: Response, studentId: number) {
  const id = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + sessionDays * 24 * 60 * 60 * 1000);
  return prisma.session.create({ data: { id, studentId, expiresAt } }).then(() => {
    res.cookie(cookieName, id, { httpOnly: true, secure: isProduction, sameSite: isProduction ? 'none' : 'lax', expires: expiresAt, path: '/' });
  });
}

async function extractText(file: Express.Multer.File) {
  if (file.mimetype === 'application/pdf') {
    try { const { PDFParse } = await import('pdf-parse'); const parser = new PDFParse({ data: fs.readFileSync(file.path) }); const data = await parser.getText(); await parser.destroy(); return clean(data.text).slice(0, 30000); } catch { return ''; }
  }
  if (file.mimetype === 'text/plain') return fs.readFileSync(file.path, 'utf8').slice(0, 30000);
  return '';
}

function hasExpectedFileSignature(file: Express.Multer.File) {
  const contents = fs.readFileSync(file.path);
  const header = contents.subarray(0, 12);
  switch (file.mimetype) {
    case 'image/jpeg':
      return header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
    case 'image/png':
      return header.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    case 'image/webp':
      return header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP';
    case 'application/pdf':
      return header.toString('ascii', 0, 5) === '%PDF-';
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
      return header[0] === 0x50 && header[1] === 0x4b && header[2] === 0x03 && header[3] === 0x04;
    case 'text/plain':
      if (contents.includes(0)) return false;
      try {
        new TextDecoder('utf-8', { fatal: true }).decode(contents);
        return true;
      } catch {
        return false;
      }
    default:
      return false;
  }
}

function resolveStoredUploadPath(storagePath: string) {
  const resolvedPath = path.resolve(storagePath);
  const relativePath = path.relative(uploadDir, resolvedPath);
  if (!relativePath || relativePath === '..' || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
    throw new Error('Stored upload path is outside the configured upload directory.');
  }
  return resolvedPath;
}

async function removeUploadFiles(storagePaths: string[], operation: string) {
  const failures: string[] = [];
  for (const storagePath of storagePaths) {
    try {
      await fs.promises.unlink(resolveStoredUploadPath(storagePath));
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        failures.push((error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN');
      }
    }
  }
  if (failures.length) {
    console.error('Upload cleanup failed.', { operation, failureCount: failures.length, errorCodes: failures });
  }
  return failures.length;
}

async function openAiChat(history: Array<{role: string; content: string}>, images: string[], systemPrompt: string) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error('OPENAI_API_KEY');
  const model = process.env.OPENAI_MODEL ?? 'gpt-4o-mini';
  const messages: any[] = [{ role: 'system', content: systemPrompt }, ...history.slice(-20).map((m) => m.role === 'assistant' ? { role: 'assistant', content: m.content } : { role: 'user', content: m.content })];
  const last = messages[messages.length - 1];
  if (last?.role === 'user' && images.length) last.content = [{ type: 'text', text: String(last.content) }, ...images.map((base64) => ({ type: 'image_url', image_url: { url: base64 } }))];
  const response = await fetch('https://api.openai.com/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: JSON.stringify({ model, temperature: 0.35, messages }), signal: AbortSignal.timeout(aiRequestTimeoutMs) });
  const payload = await response.json() as any;
  if (!response.ok) {
    const error = new Error('OpenAI request failed.') as Error & { status?: number; code?: string };
    error.status = response.status;
    error.code = typeof payload?.error?.code === 'string' ? payload.error.code : undefined;
    throw error;
  }
  const text = payload.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error('لم يرجع مزود الذكاء الاصطناعي رداً صالحاً.');
  return text;
}

async function geminiChat(history: Array<{role: string; content: string}>, images: string[], systemPrompt: string) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY');
  const model = process.env.GEMINI_MODEL ?? 'gemini-2.0-flash';
  const client = new GoogleGenAI({ apiKey: key, httpOptions: { timeout: aiRequestTimeoutMs, retryOptions: { attempts: 1 } } });
  const recentHistory = history.slice(-20);
  const contents = recentHistory.map((message, index) => {
    if (index === recentHistory.length - 1 && message.role === 'user' && images.length) {
      const inlineImages = images.map((dataUrl) => {
        const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
        return match ? { inlineData: { mimeType: match[1], data: match[2] } } : null;
      }).filter(Boolean) as Array<{inlineData: {mimeType: string; data: string}}>;
      return { role: 'user', parts: [{ text: message.content }, ...inlineImages] };
    }
    return { role: message.role === 'assistant' ? 'model' : 'user', parts: [{ text: message.content }] };
  });
  const response = await client.models.generateContent({
    model,
    contents,
    config: {
      systemInstruction: systemPrompt,
      temperature: 0.35,
      maxOutputTokens: 2048,
    },
  });
  const text = response.text?.trim();
  if (!text) throw new Error('لم يرجع مزود الذكاء الاصطناعي رداً صالحاً.');
  return text;
}

async function groqChat(history: Array<{role: string; content: string}>, images: string[], systemPrompt: string) {
  const key = process.env.GROQ_API_KEY?.trim();
  if (!key) throw new Error('GROQ_API_KEY');
  const model = process.env.GROQ_MODEL?.trim() || 'qwen/qwen3.8-27b';
  const messages: any[] = [
    { role: 'system', content: systemPrompt },
    ...history.slice(-20).map((message) => ({
      role: message.role === 'assistant' ? 'assistant' : 'user',
      content: message.content,
    })),
  ];
  const last = messages[messages.length - 1];
  if (last?.role === 'user' && images.length) {
    last.content = [
      { type: 'text', text: String(last.content) },
      ...images.map((dataUrl) => ({
        type: 'image_url',
        image_url: { url: dataUrl },
      })),
    ];
  }
  const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`,
    },
    signal: AbortSignal.timeout(aiRequestTimeoutMs),
    body: JSON.stringify({
      model,
      temperature: 0.35,
      max_completion_tokens: 2048,
      messages,
    }),
  });
  const payload = await response.json() as any;
  if (!response.ok) {
    const providerError = payload?.error;
    const error = new Error(typeof providerError?.message === 'string' ? providerError.message : 'فشل مزود Groq الذكاء الاصطناعي.') as Error & { status?: number; code?: string };
    error.status = response.status;
    error.code = providerError?.code;
    throw error;
  }
  const text = payload.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error('لم يرجع مزود Groq رداً صالحاً.');
  return text;
}

app.get('/api/health', asyncHandler(async (_req, res) => { try { await prisma.$queryRaw`SELECT 1`; res.json({ status: 'ok', service: 'efhamny-server', database: 'sqlite' }); } catch (error) { console.error('Health check database query failed.', { errorCode: (error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN' }); res.status(500).json({ status: 'error' }); } }));

app.post('/api/auth/register', asyncHandler(async (req, res) => {
  const name = clean(req.body?.name), email = clean(req.body?.email).toLowerCase(), password = clean(req.body?.password);
  const educationalSystem = clean(req.body?.educationalSystem), educationalStage = clean(req.body?.educationalStage), grade = clean(req.body?.grade), track = clean(req.body?.track);
  if (name.length < 2) return res.status(400).json({ error: 'أدخل الاسم بصورة صحيحة.' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'البريد الإلكتروني غير صحيح.' });
  if (password.length < 8) return res.status(400).json({ error: 'كلمة المرور يجب ألا تقل عن 8 أحرف.' });
  if (!educationalSystem || !educationalStage || !grade) return res.status(400).json({ error: 'اختر النظام التعليمي والمرحلة والصف.' });
  try {
    const student = await prisma.student.create({ data: { name, email, passwordHash: await bcrypt.hash(password, 12), educationalSystem, educationalStage, grade, track: track || null, academicYear: '2026/2027' } });
    await setSession(res, student.id); res.status(201).json({ student: publicStudent(student) });
  } catch (error: any) { if (error?.code === 'P2002') return res.status(409).json({ error: 'هذا البريد مسجل بالفعل.' }); return res.status(500).json({ error: 'تعذر إنشاء الحساب.' }); }
}));

app.post('/api/auth/login', asyncHandler(async (req, res) => {
  const email = clean(req.body?.email).toLowerCase(), password = clean(req.body?.password);
  if (!email || !password) return res.status(400).json({ error: 'أدخل البريد وكلمة المرور.' });
  const student = await prisma.student.findUnique({ where: { email } });
  if (!student || !(await bcrypt.compare(password, student.passwordHash))) return res.status(401).json({ error: 'البريد الإلكتروني أو كلمة المرور غير صحيحة.' });
  await setSession(res, student.id); res.json({ student: publicStudent(student) });
}));

app.post('/api/auth/logout', auth, asyncHandler(async (req, res) => { const id = req.cookies?.[cookieName]; if (id) await prisma.session.deleteMany({ where: { id, studentId: (req as any).student.id } }); res.clearCookie(cookieName, { path: '/' }); res.json({ ok: true }); }));
app.get('/api/auth/me', auth, (req, res) => res.json({ student: publicStudent((req as any).student) }));
app.patch('/api/profile', auth, asyncHandler(async (req, res) => {
  const body = req.body ?? {}; const data: any = {};
  if (clean(body.name).length >= 2) data.name = clean(body.name);
  if (clean(body.educationalSystem)) data.educationalSystem = clean(body.educationalSystem);
  if (clean(body.educationalStage)) data.educationalStage = clean(body.educationalStage);
  if (clean(body.grade)) data.grade = clean(body.grade);
  data.track = clean(body.track) || null;
  const student = await prisma.student.update({ where: { id: (req as any).student.id }, data });
  res.json({ student: publicStudent(student) });
}));

app.get('/api/conversations', auth, asyncHandler(async (req, res) => {
  const conversations = await prisma.conversation.findMany({ where: { studentId: (req as any).student.id }, orderBy: { updatedAt: 'desc' }, include: { messages: { orderBy: { createdAt: 'asc' }, take: 1 } } });
  res.json({ conversations: conversations.map((c) => ({ id: c.id, title: c.title, updatedAt: c.updatedAt.toISOString(), preview: c.messages[0]?.content ?? '' })) });
}));
app.get('/api/conversations/search', auth, asyncHandler(async (req, res) => {
  const query = clean(req.query.q);
  if (query.length < 2 || query.length > 100) return res.status(400).json({ error: 'أدخل عبارة بحث من حرفين إلى 100 حرف.' });
  const conversations = await prisma.conversation.findMany({
    where: {
      studentId: (req as any).student.id,
      OR: [
        { title: { contains: query } },
        { messages: { some: { content: { contains: query } } } },
      ],
    },
    select: {
      id: true,
      title: true,
      updatedAt: true,
      messages: {
        where: { content: { contains: query } },
        orderBy: { createdAt: 'desc' },
        take: 1,
        select: { id: true, content: true },
      },
    },
    orderBy: { updatedAt: 'desc' },
    take: 30,
  });
  res.json({
    conversations: conversations.map((conversation) => {
      const match = conversation.messages[0];
      return {
        id: conversation.id,
        title: conversation.title,
        updatedAt: conversation.updatedAt.toISOString(),
        preview: match ? createSearchSnippet(match.content, query) : conversation.title,
        matchedMessageId: match ? String(match.id) : undefined,
      };
    }),
  });
}));
app.post('/api/conversations', auth, asyncHandler(async (req, res) => {
  const conversation = await prisma.conversation.create({ data: { title: clean(req.body?.title) || 'محادثة جديدة', studentId: (req as any).student.id } });
  res.status(201).json({ conversation: { id: conversation.id, title: conversation.title } });
}));
app.get('/api/conversations/:id/messages', auth, asyncHandler(async (req, res) => {
  const id = Number(req.params.id); const conversation = await prisma.conversation.findFirst({ where: { id, studentId: (req as any).student.id }, include: { messages: { orderBy: { createdAt: 'asc' } } } });
  if (!conversation) return res.status(404).json({ error: 'المحادثة غير موجودة.' });
  res.json({ conversation: { id: conversation.id, title: conversation.title }, messages: conversation.messages.map((m) => ({ id: String(m.id), role: m.role, content: m.content, createdAt: m.createdAt.toISOString() })) });
}));
app.patch('/api/conversations/:id', auth, asyncHandler(async (req, res) => { const id = Number(req.params.id), title = clean(req.body?.title); if (!title) return res.status(400).json({ error: 'عنوان المحادثة مطلوب.' }); const result = await prisma.conversation.updateMany({ where: { id, studentId: (req as any).student.id }, data: { title } }); if (!result.count) return res.status(404).json({ error: 'المحادثة غير موجودة.' }); res.json({ conversation: { id, title } }); }));
app.delete('/api/conversations/:id', auth, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const studentId = (req as any).student.id;
  const conversation = await prisma.conversation.findFirst({
    where: { id, studentId },
    include: { attachments: true },
  });
  if (!conversation) return res.status(404).json({ error: 'المحادثة غير موجودة.' });
  const attachmentPaths = conversation.attachments.map((attachment) => attachment.storagePath);
  const cleanupFailures = await removeUploadFiles(attachmentPaths, 'delete-conversation');
  if (cleanupFailures) {
    return res.status(500).json({ error: 'تعذر تنظيف الملفات المرفقة؛ لم يتم حذف المحادثة.' });
  }
  const result = await prisma.conversation.deleteMany({ where: { id, studentId } });
  if (!result.count) return res.status(404).json({ error: 'المحادثة غير موجودة.' });
  res.status(204).send();
}));

app.post('/api/uploads', auth, upload.array('files', 4), asyncHandler(async (req, res) => {
  const files = (req.files as Express.Multer.File[]) ?? [];
  if (!files.length) return res.status(400).json({ error: 'لم يتم اختيار ملف صالح.' });
  if (files.some((file) => !hasExpectedFileSignature(file))) {
    const cleanupFailures = await removeUploadFiles(files.map((file) => file.path), 'reject-invalid-file');
    if (cleanupFailures) return res.status(500).json({ error: 'تعذر تنظيف الملفات المرفوضة.' });
    return res.status(400).json({ error: 'محتوى أحد الملفات لا يطابق نوعه المعلن.' });
  }

  const studentId = (req as any).student.id;
  const requestedConversationId = req.body?.conversationId == null ? '' : String(req.body.conversationId).trim();
  let conversationId: number | null = null;
  let createdConversation = false;
  try {
    if (requestedConversationId) {
      const requestedId = Number(requestedConversationId);
      if (!Number.isSafeInteger(requestedId) || requestedId <= 0) {
        const cleanupFailures = await removeUploadFiles(files.map((file) => file.path), 'reject-invalid-conversation');
        return res.status(cleanupFailures ? 500 : 400).json({ error: cleanupFailures ? 'تعذر تنظيف الملفات المرفوضة.' : 'معرف المحادثة غير صالح.' });
      }
      const conversation = await prisma.conversation.findFirst({ where: { id: requestedId, studentId } });
      if (!conversation) {
        const cleanupFailures = await removeUploadFiles(files.map((file) => file.path), 'reject-unowned-conversation');
        return res.status(cleanupFailures ? 500 : 404).json({ error: cleanupFailures ? 'تعذر تنظيف الملفات المرفوضة.' : 'المحادثة غير موجودة.' });
      }
      conversationId = conversation.id;
    } else {
      const conversation = await prisma.conversation.create({ data: { title: 'محادثة جديدة', studentId } });
      conversationId = conversation.id;
      createdConversation = true;
    }
    if (conversationId === null) throw new Error('Upload conversation resolution failed.');
    const targetConversationId = conversationId;
    const extractedTexts = await Promise.all(files.map((file) => extractText(file)));
    const attachments = await prisma.$transaction(files.map((file, index) => prisma.attachment.create({
      data: {
        conversationId: targetConversationId,
        fileName: file.originalname,
        mimeType: file.mimetype,
        size: file.size,
        storagePath: file.path,
        extractedText: extractedTexts[index] || null,
      },
    })));
    res.status(201).json({
      conversation: { id: targetConversationId },
      uploads: attachments.map((attachment) => ({
        id: String(attachment.id),
        fileName: attachment.fileName,
        mimeType: attachment.mimeType,
        kind: attachment.mimeType.startsWith('image/') ? 'image' : 'document',
        size: attachment.size,
      })),
    });
  } catch (error) {
    const cleanupFailures = await removeUploadFiles(files.map((file) => file.path), 'persist-upload');
    if (createdConversation && conversationId !== null) {
      await prisma.conversation.deleteMany({ where: { id: conversationId, studentId } });
    }
    console.error('Upload persistence failed.', {
      errorCode: (error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN',
      cleanupFailures,
    });
    res.status(500).json({ error: 'تعذر حفظ الملفات. حاول مرة أخرى.' });
  }
}));

app.delete('/api/attachments/:id', auth, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'معرف الملف غير صالح.' });
  const attachment = await prisma.attachment.findFirst({
    where: { id, conversation: { studentId: (req as any).student.id } },
  });
  if (!attachment) return res.status(404).json({ error: 'الملف غير موجود.' });
  const cleanupFailures = await removeUploadFiles([attachment.storagePath], 'delete-attachment');
  if (cleanupFailures) return res.status(500).json({ error: 'تعذر تنظيف الملف؛ لم يتم حذف سجل المرفق.' });
  await prisma.attachment.delete({ where: { id: attachment.id } });
  res.status(204).send();
}));

app.post('/api/tutor', auth, asyncHandler(async (req, res) => {
  const student = (req as any).student;
  const message = clean(req.body?.message);
  if (!message) return res.status(400).json({ error: 'يرجى كتابة سؤال قبل الإرسال.' });
  const requestedTutorMode = req.body?.mode ?? 'explain';
  if (!isTutorMode(requestedTutorMode)) return res.status(400).json({ error: 'وضع التعلم غير صالح.' });
  const tutorMode: TutorMode = requestedTutorMode;
  const requestedConversationId = req.body?.conversationId == null ? '' : String(req.body.conversationId).trim();
  const rawAttachmentIds = req.body?.attachments ?? [];
  if (!Array.isArray(rawAttachmentIds) || rawAttachmentIds.length > 4 || rawAttachmentIds.some((id: unknown) => !/^\d+$/.test(String(id)))) {
    return res.status(400).json({ error: 'قائمة المرفقات غير صالحة. أعد رفع الملفات ثم حاول مجددًا.' });
  }
  const attachmentIds = rawAttachmentIds.map((id: string | number) => Number(id));
  if (new Set(attachmentIds).size !== attachmentIds.length || attachmentIds.some((id: number) => !Number.isSafeInteger(id) || id <= 0)) {
    return res.status(400).json({ error: 'قائمة المرفقات غير صالحة. أعد رفع الملفات ثم حاول مجددًا.' });
  }

  let conversation;
  if (requestedConversationId) {
    const conversationId = Number(requestedConversationId);
    if (!Number.isInteger(conversationId) || conversationId <= 0) return res.status(400).json({ error: 'معرف المحادثة غير صالح.' });
    conversation = await prisma.conversation.findFirst({
      where: { id: conversationId, studentId: student.id },
      include: { messages: { orderBy: { createdAt: 'asc' } } },
    });
    if (!conversation) return res.status(404).json({ error: 'المحادثة غير موجودة.' });
  } else {
    if (attachmentIds.length) return res.status(400).json({ error: 'أنشئ محادثة أو ارفع الملفات مجددًا قبل إرسالها.' });
    conversation = await prisma.conversation.create({
      data: { title: message.slice(0, 48), studentId: student.id },
      include: { messages: true },
    });
  }

  const attachments = attachmentIds.length
    ? await prisma.attachment.findMany({ where: { id: { in: attachmentIds }, conversationId: conversation.id } })
    : [];
  if (attachments.length !== attachmentIds.length) {
    return res.status(404).json({ error: 'أحد المرفقات غير موجود في هذه المحادثة.' });
  }

  const history = [...conversation.messages, { role: 'user', content: message, id: 0, conversationId: conversation.id, createdAt: new Date() }].map((m) => ({ role: m.role, content: m.content }));
  const images: string[] = [];
  try {
    for (const attachment of attachments) {
      const storedPath = resolveStoredUploadPath(attachment.storagePath);
      if (attachment.mimeType.startsWith('image/')) {
        const imageData = await fs.promises.readFile(storedPath);
        images.push(`data:${attachment.mimeType};base64,${imageData.toString('base64')}`);
      } else if (clean(attachment.extractedText)) {
        history[history.length - 1].content += `\n\nمحتوى المستند المستخرج:\n${clean(attachment.extractedText).slice(0, 30000)}`;
      }
    }
  } catch (error) {
    console.error('Could not read validated conversation attachments.', {
      errorCode: (error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN',
    });
    return res.status(500).json({ error: 'تعذر قراءة أحد المرفقات. أعد رفعه ثم حاول مجددًا.' });
  }

  const policyResponse = getServerPolicyResponse(message);
  if (policyResponse) {
    await prisma.message.create({ data: { conversationId: conversation.id, role: 'user', content: message } });
    const assistant = await prisma.message.create({ data: { conversationId: conversation.id, role: 'assistant', content: policyResponse } });
    await prisma.conversation.update({ where: { id: conversation.id }, data: { updatedAt: new Date() } });
    return res.json({ conversation: { id: conversation.id }, message: { id: String(assistant.id), role: 'assistant', content: policyResponse, createdAt: assistant.createdAt.toISOString() } });
  }

  const subject = clean(req.body?.subject);
  const policyMode: PolicyMode = assessmentModeEvidence([
    message,
    ...attachments.flatMap((attachment) => [attachment.fileName, attachment.extractedText]),
  ]);
  const systemPrompt = learningSystemPrompt(student, undefined, subject, policyMode, tutorMode);
  const configuredProvider = (process.env.AI_PROVIDER ?? 'groq').trim().toLowerCase();
  if (!isAiProvider(configuredProvider)) return res.status(503).json({ error: 'إعداد مزود الذكاء الاصطناعي غير صالح.' });
  const provider = configuredProvider;
  const providerKeyConfigured = provider === 'groq'
    ? Boolean(process.env.GROQ_API_KEY?.trim())
    : provider === 'gemini'
      ? Boolean(process.env.GEMINI_API_KEY?.trim())
      : Boolean(process.env.OPENAI_API_KEY?.trim());
  if (!providerKeyConfigured) {
    const requiredConfig = provider === 'groq' ? ['GROQ_API_KEY'] : provider === 'gemini' ? ['GEMINI_API_KEY'] : ['OPENAI_API_KEY'];
    return res.status(503).json({ error: 'خدمة الذكاء الاصطناعي غير مهيأة.', details: `اضبط ${requiredConfig[0]} على الخادم.`, requiredConfig, provider });
  }
  await prisma.message.create({ data: { conversationId: conversation.id, role: 'user', content: message } });
  try {
    const text = provider === 'groq'
      ? await groqChat(history, images, systemPrompt)
      : provider === 'gemini' ? await geminiChat(history, images, systemPrompt) : await openAiChat(history, images, systemPrompt);
    const assistant = await prisma.message.create({ data: { conversationId: conversation.id, role: 'assistant', content: text } });
    await prisma.conversation.update({ where: { id: conversation.id }, data: { updatedAt: new Date() } });
    res.json({ conversation: { id: conversation.id }, message: { id: String(assistant.id), role: 'assistant', content: text, createdAt: assistant.createdAt.toISOString() } });
  } catch (error) {
    const providerFailure = error instanceof Error ? error as Error & { status?: number; statusCode?: number; code?: string } : null;
    const providerStatus = providerFailure?.status ?? providerFailure?.statusCode;
    console.error('AI provider request failed.', { provider, status: providerStatus ?? 'UNKNOWN', errorCode: providerFailure?.code ?? 'UNKNOWN' });
    if (provider === 'gemini') {
      const message = error instanceof Error ? error.message : '';
      const status = providerStatus;
      if (/free tier is not available|set up billing|billing/i.test(message)) {
        return res.status(403).json({ error: 'Gemini API يتطلب تفعيل الفوترة.', details: 'المفتاح مرتبط بمشروع لا يدعم الاستخدام المجاني الحالي. فعّل الفوترة للـ Gemini API في Google AI Studio أو استخدم مفتاحاً لمشروع مفعل ومدفوع.', provider });
      }
      if (/api has not been used|is not enabled|service_disabled/i.test(message)) {
        return res.status(403).json({ error: 'خدمة Gemini غير مفعّلة للمشروع.', details: 'فعّل Generative Language API للمشروع المرتبط بمفتاح Gemini.', provider });
      }
      if (/model.*not found|model.*not supported|model_not_found|unknown model/i.test(message) && !/free tier|billing/i.test(message)) {
        return res.status(404).json({ error: 'موديل Gemini غير متاح لهذا المفتاح.', details: 'تحقق من قيمة GEMINI_MODEL أو استخدم موديل متاح لحسابك وموقعك.', provider });
      }
      if (status === 401 || status === 403 || /api[_ -]?key|invalid.*key|permission denied|unauthorized|permission/i.test(message)) {
        return res.status(502).json({ error: 'مفتاح Gemini غير صالح أو غير مصرّح له.', details: 'تحقق من GEMINI_API_KEY قيود المفتاح وأذونات مشروع Google المرتبط.', provider });
      }
      if (status === 429 || /quota|rate limit|resource exhausted/i.test(message)) {
        return res.status(429).json({ error: 'تم تجاوز حصة مزود Gemini.', details: 'حاول مجدداً بعد قليل أو تحقق من حصة واجهة Gemini.', provider });
      }
      return res.status(502).json({ error: 'تعذر الرد من مزود الذكاء الاصطناعي.', details: 'تعذر الاتصال بخدمة Gemini. تحقق من اتصال الخادم ومفتاحه وموديل GEMINI_MODEL.', provider });
    }
    if (provider === 'openai') {
      if (providerStatus === 401 || providerStatus === 403) {
        return res.status(502).json({ error: 'مفتاح OpenAI غير صالح أو غير مصرّح له.', details: 'تحقق من OPENAI_API_KEY وأذونات مشروع OpenAI المرتبط.', provider });
      }
      if (providerStatus === 429) return res.status(429).json({ error: 'تم تجاوز حصة مزود OpenAI.', provider });
      if (providerStatus === 404) return res.status(404).json({ error: 'موديل OpenAI غير متاح لهذا المفتاح.', provider });
      return res.status(502).json({ error: 'تعذر الرد من مزود الذكاء الاصطناعي.', provider });
    }
    if (provider === 'groq') {
      const message = error instanceof Error ? error.message : '';
      const status = (error as any)?.status ?? (error as any)?.statusCode;
      if (/GROQ_API_KEY/.test(message)) {
        return res.status(503).json({ error: 'خدمة Groq غير مهيأة.', details: 'اضبط GROQ_API_KEY على الخادم.', requiredConfig: ['GROQ_API_KEY'], provider });
      }
      if (status === 401 || status === 403 || /invalid.*api.?key|invalid.*token|authentication|unauthorized/i.test(message)) {
        return res.status(502).json({ error: 'مفتاح Groq غير صالح أو غير مصرّح له.', details: 'تحقق من GROQ_API_KEY في بيئة الخادم دون مشاركته في الأكواد أو الواجهة.', provider });
      }
      if (status === 429 || /rate.?limit|too many requests|quota/i.test(message)) {
        return res.status(429).json({ error: 'تم تجاوز حصة Groq المجانية مؤقتاً.', details: 'انتظر قليلاً ثم أعد المحاولة. لا توجد عملية احتياطية مدفوعة مضبوطة.', provider });
      }
      if (status === 404 || /model.*does not exist|model.*not found|invalid.*model/i.test(message)) {
        return res.status(404).json({ error: 'موديل Groq غير متاح لحسابك.', details: 'تحقق من GROQ_MODEL؛ الموديل الافتراضي هو qwen/qwen3.8-27b.', provider });
      }
      return res.status(502).json({ error: 'تعذر الرد من مزود الذكاء الاصطناعي.', details: 'تعذر الاتصال بخدمة Groq. تحقق من اتصال الخادم ومفتاحه وموديل GROQ_MODEL.', provider });
    }
    res.status(502).json({ error: 'تعذر الرد من مزود الذكاء الاصطناعي.', provider });
  }
}));

const curriculum: Array<{id:string;name:string;educationalSystem:string;stage:string;grade:string;track?:string;verified:boolean;sourceNote:string}> = [];
const add = (system:string, stage:string, grade:string, names:string[], track?:string, verified=false) => names.forEach((name,i)=>curriculum.push({id:`${system}-${stage}-${grade}-${track||'core'}-${i}`,name,educationalSystem:system,stage,grade,track,verified,sourceNote:verified?'Minister of Education student books 2026/2027':'Official detailed grade listing requires verification'}));
for (let g=1;g<=6;g++) add('primary','primary',`primary-${g}`,['اللغة العربية','الرياضيات','العلوم','الدراسات الاجتماعية','اللغة الإنجليزية','المهارات الرقمية'],undefined,false);
for (let g=1;g<=3;g++) add('preparatory','preparatory',`prep-${g}`,['اللغة العربية','الرياضيات','العلوم','الدراسات الاجتماعية','اللغة الإنجليزية','التعليم الفني والتكنولوجي'],undefined,false);
add('general-secondary','secondary','secondary-1',['اللغة العربية','اللغة الأجنبية الأولى','الرياضيات','الفيزياء','الكيمياء','الأحياء','التاريخ','الجغرافيا','الفلسفة والمنطق','التربية الوطنية'],undefined,false);
add('general-secondary','secondary','secondary-2',['اللغة العربية','اللغة الأجنبية الأولى','الرياضيات','الفيزياء','الكيمياء','الأحياء','التاريخ','الجغرافيا','الفلسفة والمنطق','التربية الوطنية'],undefined,false);
add('general-secondary','secondary','secondary-3',['اللغة العربية','اللغة الأجنبية الأولى','الرياضيات','الفيزياء','الكيمياء','الأحياء','التاريخ','الجغرافيا','الفلسفة والمنطق','التربية الوطنية'],undefined,false);
add('egyptian-baccalaureate','secondary','bacc-1',['المواد الأساسية — تحتاج تحققاً تفصيلياً من المكتبة الإلكترونية الرسمية'],undefined,false);
add('egyptian-baccalaureate','secondary','bacc-2',['المواد الأساسية لجميع المسارات'],undefined,false);
for (const track of ['medicine-life','engineering-cs','business','arts-literature']) add('egyptian-baccalaureate','secondary','bacc-2',['المواد التخصصية للمسار'],track,false);

app.get('/api/curriculum', auth, (req, res) => { const system=clean(req.query.system), grade=clean(req.query.grade), track=clean(req.query.track); const items=curriculum.filter((x)=>(!system||x.educationalSystem===system)&&(!grade||x.grade===grade)&&(!track||!x.track||x.track===track)); res.json({ academicYear:'2026/2027', items, sources:{ moe:'https://moe.gov.eg/', studentBooks:'https://studentbooks.moe.gov.eg/Books', baccalaureate:'https://ellibrary.moe.gov.eg/EgyptianBaccalaureate/' } }); });
app.get('/api/subjects', auth, asyncHandler(async (req, res) => {
  const student = (req as any).student;
  const system = clean(req.query.system) || student.educationalSystem;
  const grade = clean(req.query.grade) || student.grade;
  const track = clean(req.query.track) || student.track;
  const items = curriculum.filter((x) => x.educationalSystem === system && x.grade === grade && (!track || !x.track || x.track === track));
  const states = await prisma.studentSubjectState.findMany({ where: { studentId: student.id } });
  const stateMap = new Map(states.map((s) => [s.subjectId, s.studied]));
  res.json({ items: items.map((x) => ({ ...x, studied: stateMap.get(x.id) === true })) });
}));
app.put('/api/subjects/:id', auth, asyncHandler(async (req,res)=>{ const student=(req as any).student,id=req.params.id,studied=req.body?.studied===true; const subject=curriculum.find((x)=>x.id===id); if(!subject) return res.status(404).json({error:'المادة غير موجودة.'}); await prisma.subject.upsert({where:{id},update:{name:subject.name,educationalSystem:subject.educationalSystem,stage:subject.stage,grade:subject.grade,track:subject.track,verified:subject.verified,sourceNote:subject.sourceNote},create:{id,name:subject.name,educationalSystem:subject.educationalSystem,stage:subject.stage,grade:subject.grade,track:subject.track,verified:subject.verified,sourceNote:subject.sourceNote}}); await prisma.studentSubjectState.upsert({where:{studentId_subjectId:{studentId:student.id,subjectId:id}},update:{studied},create:{studentId:student.id,subjectId:id,studied}}); res.json({subjectId:id,studied}); }));

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof multer.MulterError) {
    return res.status(400).json({ error: error.code === 'LIMIT_FILE_SIZE' ? 'حجم الملف يتجاوز 10 ميجابايت.' : 'تعذر رفع الملف.' });
  }
  const failure: Error & { status?: number; code?: string } = error instanceof Error
    ? error as Error & { status?: number; code?: string }
    : new Error('Unknown request error.');
  const status = typeof failure.status === 'number' && Number.isInteger(failure.status) && failure.status >= 400 && failure.status < 500 ? failure.status : 500;
  if (status >= 500) console.error('Unhandled API request error.', { errorCode: failure.code ?? 'UNKNOWN' });
  res.status(status).json({ error: status === 403 ? 'مصدر الطلب غير مسموح.' : status < 500 ? 'تعذر معالجة الطلب.' : 'حدث خطأ داخلي. حاول مرة أخرى.' });
});

export { app, prisma };

if (process.env.NODE_ENV !== 'test') {
  app.listen(port, () => console.log(`EFHAMNY server listening on http://localhost:${port}`));
}
