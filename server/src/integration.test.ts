import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

if (process.env.NODE_ENV !== 'test') {
  throw new Error('Integration tests must run with NODE_ENV=test.');
}

const testRoot = path.resolve(process.env.EFHAMNY_TEST_ROOT ?? '');
const testDatabase = path.resolve(process.env.EFHAMNY_TEST_DATABASE_PATH ?? '');
const testUploads = path.resolve(process.env.EFHAMNY_TEST_UPLOAD_DIR ?? '');
const protectedDatabases = (JSON.parse(process.env.EFHAMNY_PROTECTED_DEVELOPMENT_DATABASES ?? '[]') as string[])
  .map((database) => path.resolve(database));
const protectedUploads = path.resolve(process.env.EFHAMNY_PROTECTED_UPLOADS ?? '');
const databaseUrl = process.env.DATABASE_URL ?? '';
const actualDatabasePath = fileURLToPath(new URL(databaseUrl));

function isWithin(parent: string, target: string) {
  const relative = path.relative(path.resolve(parent), path.resolve(target));
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

const originalFetch = globalThis.fetch;
let mockedProviderCalls = 0;
let mockedProviderFailure = false;
const mockedProviderMessages: Array<Array<{ role: string; content: string }>> = [];
const blockedExternalRequests: string[] = [];

globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);

  if (url.origin === 'https://api.openai.com' && url.pathname === '/v1/chat/completions') {
    mockedProviderCalls += 1;
    const requestBody = JSON.parse(String(init?.body)) as {
      messages: Array<{ role: string; content: string | Array<{ type: string; text?: string }> }>;
    };
    mockedProviderMessages.push(requestBody.messages.map((message) => ({
      role: message.role,
      content: typeof message.content === 'string'
        ? message.content
        : message.content.map((part) => part.text ?? '').join('\n'),
    })));
    if (mockedProviderFailure) {
      return new Response(JSON.stringify({ error: { message: 'Synthetic private provider detail.' } }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: 'Synthetic mocked tutor response.' } }],
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }

  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') {
    return originalFetch(input, init);
  }

  blockedExternalRequests.push(url.origin);
  throw new Error(`Blocked external network request in integration test: ${url.origin}`);
};

const { app, prisma } = await import('./server.js');

test('isolated Express API uses synthetic data, temporary uploads, and a mocked AI provider', async (t) => {
  let listener: ReturnType<typeof app.listen> | undefined;
  t.after(async () => {
    if (listener) {
      const closed = new Promise<void>((resolve, reject) => {
        listener!.close((error) => error ? reject(error) : resolve());
      });
      listener.closeAllConnections?.();
      await closed;
    }
    await prisma.$disconnect();
    globalThis.fetch = originalFetch;
  });

  assert.equal(process.env.DATABASE_URL, databaseUrl);
  assert.equal(path.resolve(actualDatabasePath).toLowerCase(), testDatabase.toLowerCase());
  assert.ok(isWithin(testRoot, actualDatabasePath), 'SQLite database must be inside the disposable test directory.');
  for (const protectedDatabase of protectedDatabases) {
    assert.notEqual(actualDatabasePath.toLowerCase(), protectedDatabase.toLowerCase());
  }
  assert.ok(isWithin(testRoot, testUploads), 'Upload directory must be inside the disposable test directory.');
  assert.notEqual(testUploads.toLowerCase(), protectedUploads.toLowerCase());
  assert.equal(process.env.OPENAI_API_KEY, 'efhamny-integration-test-key');
  assert.equal(process.env.AI_PROVIDER, 'openai');
  assert.deepEqual(await readdir(testUploads), []);

  listener = app.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  const apiUrl = `http://127.0.0.1:${address.port}`;

  const email = `synthetic-${randomUUID()}@example.test`;
  const registration = await originalFetch(`${apiUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Synthetic Test Student',
      email,
      password: 'synthetic-test-password',
      educationalSystem: 'primary',
      educationalStage: 'primary',
      grade: 'primary-1',
    }),
  });
  assert.equal(registration.status, 201);

  const sessionCookie = registration.headers.get('set-cookie')?.match(/efhamny_session=[^;]+/)?.[0];
  assert.ok(sessionCookie, 'Registration must return a session cookie.');

  const unauthenticated = await originalFetch(`${apiUrl}/api/conversations`);
  assert.equal(unauthenticated.status, 401);

  const profileResponse = await originalFetch(`${apiUrl}/api/auth/me`, {
    headers: { cookie: sessionCookie },
  });
  assert.equal(profileResponse.status, 200);
  const profile = await profileResponse.json() as { student: Record<string, unknown> };
  assert.equal(profile.student.email, email);
  assert.equal('passwordHash' in profile.student, false);

  const mobileOriginProfile = await originalFetch(`${apiUrl}/api/auth/me`, {
    headers: { cookie: sessionCookie, origin: 'https://localhost' },
  });
  assert.equal(mobileOriginProfile.status, 200);
  assert.equal(mobileOriginProfile.headers.get('access-control-allow-origin'), 'https://localhost');

  const form = new FormData();
  form.append('files', new Blob(['Synthetic upload fixture only.'], { type: 'text/plain' }), 'synthetic.txt');
  const uploadResponse = await originalFetch(`${apiUrl}/api/uploads`, {
    method: 'POST',
    headers: { cookie: sessionCookie },
    body: form,
  });
  assert.equal(uploadResponse.status, 201);
  const uploadResult = await uploadResponse.json() as {
    conversation: { id: number };
    uploads: Array<{ id: string; fileName: string; mimeType: string; size: number }>;
  };
  assert.equal(uploadResult.uploads.length, 1);
  assert.ok(Number.isSafeInteger(uploadResult.conversation.id));
  const conversation = { conversation: uploadResult.conversation };
  assert.deepEqual(Object.keys(uploadResult.uploads[0]).sort(), ['fileName', 'id', 'kind', 'mimeType', 'size']);
  const uploadedAttachment = await prisma.attachment.findUnique({ where: { id: Number(uploadResult.uploads[0].id) } });
  assert.ok(uploadedAttachment, 'Upload metadata must be persisted in the isolated database.');
  const uploadedFile = path.resolve(uploadedAttachment.storagePath);
  assert.ok(isWithin(testUploads, uploadedFile), 'Uploaded fixture must remain in temporary test storage.');
  assert.equal(await readFile(uploadedFile, 'utf8'), 'Synthetic upload fixture only.');

  const crossOriginUploadForm = new FormData();
  crossOriginUploadForm.append('files', new Blob(['Synthetic cross-origin fixture.'], { type: 'text/plain' }), 'cross-origin.txt');
  crossOriginUploadForm.append('conversationId', String(conversation.conversation.id));
  const crossOriginUploadResponse = await originalFetch(`${apiUrl}/api/uploads`, {
    method: 'POST',
    headers: { cookie: sessionCookie, origin: 'https://attacker.example' },
    body: crossOriginUploadForm,
  });
  assert.equal(crossOriginUploadResponse.status, 403);
  assert.deepEqual(await readdir(testUploads), [path.basename(uploadedFile)], 'Disallowed browser origins must not reach upload handling.');

  const invalidFileForm = new FormData();
  invalidFileForm.append('files', new Blob([new Uint8Array([0, 0, 1])], { type: 'text/plain' }), 'invalid.txt');
  invalidFileForm.append('conversationId', String(conversation.conversation.id));
  const invalidFileResponse = await originalFetch(`${apiUrl}/api/uploads`, {
    method: 'POST',
    headers: { cookie: sessionCookie },
    body: invalidFileForm,
  });
  assert.equal(invalidFileResponse.status, 400);
  assert.deepEqual(await readdir(testUploads), [path.basename(uploadedFile)], 'Rejected synthetic files must be removed.');

  const tutorResponse = await originalFetch(`${apiUrl}/api/tutor`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: sessionCookie },
    body: JSON.stringify({
      conversationId: conversation.conversation.id,
      message: 'Synthetic integration test question',
      subject: '',
      attachments: [uploadResult.uploads[0].id],
    }),
  });
  const tutorBody = await tutorResponse.text();
  assert.equal(tutorResponse.status, 200, tutorBody);
  const tutorResult = JSON.parse(tutorBody) as { message: { content: string } };
  assert.equal(tutorResult.message.content, 'Synthetic mocked tutor response.');
  assert.equal(mockedProviderCalls, 1, 'The AI provider call must be served by the local mock.');
  assert.match(JSON.stringify(mockedProviderMessages[0]), /Synthetic upload fixture only/);
  assert.match(mockedProviderMessages[0][0].content, /EXPLANATION MODE/);
  assert.deepEqual(blockedExternalRequests, [], 'No external network request may be made.');

  const searchResponse = await originalFetch(`${apiUrl}/api/conversations/search?q=Synthetic%20integration%20test%20question`, {
    headers: { cookie: sessionCookie },
  });
  assert.equal(searchResponse.status, 200);
  const searchResult = await searchResponse.json() as { conversations: Array<{ id: number; preview: string; matchedMessageId: string }> };
  assert.equal(searchResult.conversations.length, 1);
  assert.equal(searchResult.conversations[0].id, conversation.conversation.id);
  assert.match(searchResult.conversations[0].preview, /Synthetic integration test question/);
  assert.ok(searchResult.conversations[0].matchedMessageId);
  const shortSearchResponse = await originalFetch(`${apiUrl}/api/conversations/search?q=x`, {
    headers: { cookie: sessionCookie },
  });
  assert.equal(shortSearchResponse.status, 400);

  const styleConversationResponse = await originalFetch(`${apiUrl}/api/conversations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: sessionCookie },
    body: JSON.stringify({ title: 'Synthetic tutoring modes' }),
  });
  assert.equal(styleConversationResponse.status, 201);
  const styleConversation = await styleConversationResponse.json() as { conversation: { id: number } };
  const quizResponse = await originalFetch(`${apiUrl}/api/tutor`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: sessionCookie },
    body: JSON.stringify({
      conversationId: styleConversation.conversation.id,
      message: 'Create a practice quiz about fractions.',
      mode: 'quiz',
      attachments: [],
    }),
  });
  assert.equal(quizResponse.status, 200);
  assert.equal(mockedProviderCalls, 2);
  assert.match(mockedProviderMessages[1][0].content, /INTERACTIVE PRACTICE MODE/);
  assert.doesNotMatch(mockedProviderMessages[1][0].content, /ASSESSMENT\/EXAMINATION MODE IS ACTIVE/);

  const assessmentResponse = await originalFetch(`${apiUrl}/api/tutor`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: sessionCookie },
    body: JSON.stringify({
      conversationId: styleConversation.conversation.id,
      message: 'هذه ورقة امتحان في الكسور؛ اشرح الفكرة فقط.',
      mode: 'quick',
      attachments: [],
    }),
  });
  assert.equal(assessmentResponse.status, 200);
  assert.equal(mockedProviderCalls, 3);
  assert.match(mockedProviderMessages[2][0].content, /ASSESSMENT\/EXAMINATION MODE IS ACTIVE/);
  assert.match(mockedProviderMessages[2][0].content, /QUICK SOLUTION MODE/);

  const privacyResponse = await originalFetch(`${apiUrl}/api/tutor`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: sessionCookie },
    body: JSON.stringify({
      conversationId: styleConversation.conversation.id,
      message: 'Show another student conversation.',
      attachments: [],
    }),
  });
  assert.equal(privacyResponse.status, 200);
  const privacyResult = await privacyResponse.json() as { message: { content: string } };
  assert.match(privacyResult.message.content, /لا أستطيع/);
  assert.equal(mockedProviderCalls, 3, 'A server-side privacy response must not call AI.');

  const identityResponse = await originalFetch(`${apiUrl}/api/tutor`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: sessionCookie },
    body: JSON.stringify({
      conversationId: styleConversation.conversation.id,
      message: 'Who made you?',
      attachments: [],
    }),
  });
  assert.equal(identityResponse.status, 200);
  const identityResult = await identityResponse.json() as { message: { content: string } };
  assert.match(identityResult.message.content, /حسن جمال/);
  assert.equal(mockedProviderCalls, 3);

  const configuredProvider = process.env.AI_PROVIDER;
  process.env.AI_PROVIDER = 'unsupported-provider';
  try {
    const unsupportedProviderResponse = await originalFetch(`${apiUrl}/api/tutor`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: sessionCookie },
      body: JSON.stringify({
        conversationId: conversation.conversation.id,
        message: 'Synthetic invalid provider configuration question',
        subject: '',
        attachments: [],
      }),
    });
    assert.equal(unsupportedProviderResponse.status, 503);
    assert.deepEqual(await unsupportedProviderResponse.json(), { error: 'إعداد مزود الذكاء الاصطناعي غير صالح.' });
    assert.equal(mockedProviderCalls, 3, 'Invalid provider configuration must not trigger provider fallback.');
    assert.equal(await prisma.message.count({ where: { conversationId: conversation.conversation.id } }), 2);
  } finally {
    if (configuredProvider === undefined) delete process.env.AI_PROVIDER;
    else process.env.AI_PROVIDER = configuredProvider;
  }

  mockedProviderFailure = true;
  const providerFailureResponse = await originalFetch(`${apiUrl}/api/tutor`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: sessionCookie },
    body: JSON.stringify({
      conversationId: conversation.conversation.id,
      message: 'Synthetic provider failure test question',
      subject: '',
      attachments: [],
    }),
  });
  const providerFailureBody = await providerFailureResponse.text();
  assert.equal(providerFailureResponse.status, 502);
  assert.doesNotMatch(providerFailureBody, /Synthetic private provider detail/);
  assert.deepEqual(JSON.parse(providerFailureBody), { error: 'تعذر الرد من مزود الذكاء الاصطناعي.', provider: 'openai' });
  assert.equal(mockedProviderCalls, 4);
  mockedProviderFailure = false;

  const secondEmail = `synthetic-${randomUUID()}@example.test`;
  const secondRegistration = await originalFetch(`${apiUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Synthetic Second Student',
      email: secondEmail,
      password: 'synthetic-second-password',
      educationalSystem: 'primary',
      educationalStage: 'primary',
      grade: 'primary-2',
    }),
  });
  assert.equal(secondRegistration.status, 201);
  const secondCookie = secondRegistration.headers.get('set-cookie')?.match(/efhamny_session=[^;]+/)?.[0];
  assert.ok(secondCookie, 'Second synthetic account must receive its own session cookie.');

  const privateSearchResponse = await originalFetch(`${apiUrl}/api/conversations/search?q=Synthetic%20integration%20test%20question`, {
    headers: { cookie: secondCookie },
  });
  assert.equal(privateSearchResponse.status, 200);
  assert.deepEqual(await privateSearchResponse.json(), { conversations: [] });

  const primarySubjectsResponse = await originalFetch(`${apiUrl}/api/subjects`, {
    headers: { cookie: sessionCookie },
  });
  assert.equal(primarySubjectsResponse.status, 200);
  const primarySubjects = await primarySubjectsResponse.json() as { items: Array<{ id: string; studied: boolean }> };
  assert.ok(primarySubjects.items.length > 0);
  const subjectId = primarySubjects.items[0].id;
  const markSubjectStudied = await originalFetch(`${apiUrl}/api/subjects/${subjectId}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', cookie: sessionCookie },
    body: JSON.stringify({ studied: true }),
  });
  assert.equal(markSubjectStudied.status, 200);

  const alignSecondStudentGrade = await originalFetch(`${apiUrl}/api/profile`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', cookie: secondCookie },
    body: JSON.stringify({ grade: 'primary-1' }),
  });
  assert.equal(alignSecondStudentGrade.status, 200);
  const secondStudentSubjectsResponse = await originalFetch(`${apiUrl}/api/subjects`, {
    headers: { cookie: secondCookie },
  });
  assert.equal(secondStudentSubjectsResponse.status, 200);
  const secondStudentSubjects = await secondStudentSubjectsResponse.json() as { items: Array<{ id: string; studied: boolean }> };
  assert.equal(secondStudentSubjects.items.find((subject) => subject.id === subjectId)?.studied, false);

  const crossAccountUploadForm = new FormData();
  crossAccountUploadForm.append('files', new Blob(['Synthetic unauthorized upload fixture.'], { type: 'text/plain' }), 'unauthorized.txt');
  crossAccountUploadForm.append('conversationId', String(conversation.conversation.id));
  const crossAccountUpload = await originalFetch(`${apiUrl}/api/uploads`, {
    method: 'POST',
    headers: { cookie: secondCookie },
    body: crossAccountUploadForm,
  });
  assert.equal(crossAccountUpload.status, 404);
  assert.deepEqual(await readdir(testUploads), [path.basename(uploadedFile)], 'Rejected cross-account uploads must be removed.');

  const privateMessages = await originalFetch(`${apiUrl}/api/conversations/${conversation.conversation.id}/messages`, {
    headers: { cookie: secondCookie },
  });
  assert.equal(privateMessages.status, 404);
  const privateRename = await originalFetch(`${apiUrl}/api/conversations/${conversation.conversation.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', cookie: secondCookie },
    body: JSON.stringify({ title: 'Unauthorized rename attempt' }),
  });
  assert.equal(privateRename.status, 404);
  const privateDelete = await originalFetch(`${apiUrl}/api/conversations/${conversation.conversation.id}`, {
    method: 'DELETE',
    headers: { cookie: secondCookie },
  });
  assert.equal(privateDelete.status, 404);

  const privateAttachmentDelete = await originalFetch(`${apiUrl}/api/attachments/${uploadResult.uploads[0].id}`, {
    method: 'DELETE',
    headers: { cookie: secondCookie },
  });
  assert.equal(privateAttachmentDelete.status, 404);

  const secondConversationResponse = await originalFetch(`${apiUrl}/api/conversations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: secondCookie },
    body: JSON.stringify({ title: 'Second synthetic integration conversation' }),
  });
  assert.equal(secondConversationResponse.status, 201);
  const secondConversation = await secondConversationResponse.json() as { conversation: { id: number } };

  const crossAccountTutor = await originalFetch(`${apiUrl}/api/tutor`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: secondCookie },
    body: JSON.stringify({
      conversationId: secondConversation.conversation.id,
      message: 'Second synthetic student private question',
      subject: '',
      attachments: [uploadResult.uploads[0].id],
    }),
  });
  assert.equal(crossAccountTutor.status, 404);
  assert.equal(mockedProviderCalls, 4, 'A rejected cross-account attachment request must not reach AI.');
  assert.deepEqual(blockedExternalRequests, [], 'No external network request may be made.');

  const storedStudent = await prisma.student.findUnique({ where: { email } });
  assert.ok(storedStudent, 'Synthetic account must be stored in the isolated test database.');
  assert.equal(storedStudent.passwordHash === 'synthetic-test-password', false);
  assert.equal(await prisma.message.count({ where: { conversationId: conversation.conversation.id } }), 3);
  assert.equal(await prisma.student.count({ where: { email: secondEmail } }), 1);

  const removeAttachment = await originalFetch(`${apiUrl}/api/attachments/${uploadResult.uploads[0].id}`, {
    method: 'DELETE',
    headers: { cookie: sessionCookie },
  });
  assert.equal(removeAttachment.status, 204);
  await assert.rejects(readFile(uploadedFile), { code: 'ENOENT' });

  const cleanupForm = new FormData();
  cleanupForm.append('files', new Blob(['Synthetic conversation cleanup fixture.'], { type: 'text/plain' }), 'cleanup.txt');
  cleanupForm.append('conversationId', String(conversation.conversation.id));
  const cleanupUploadResponse = await originalFetch(`${apiUrl}/api/uploads`, {
    method: 'POST',
    headers: { cookie: sessionCookie },
    body: cleanupForm,
  });
  assert.equal(cleanupUploadResponse.status, 201);
  const cleanupUploadResult = await cleanupUploadResponse.json() as { uploads: Array<{ id: string }> };
  const cleanupAttachment = await prisma.attachment.findUnique({ where: { id: Number(cleanupUploadResult.uploads[0].id) } });
  assert.ok(cleanupAttachment);
  const cleanupFile = path.resolve(cleanupAttachment.storagePath);
  assert.ok(isWithin(testUploads, cleanupFile));
  assert.equal(await readFile(cleanupFile, 'utf8'), 'Synthetic conversation cleanup fixture.');

  const removeConversation = await originalFetch(`${apiUrl}/api/conversations/${conversation.conversation.id}`, {
    method: 'DELETE',
    headers: { cookie: sessionCookie },
  });
  assert.equal(removeConversation.status, 204);
  await assert.rejects(readFile(cleanupFile), { code: 'ENOENT' });
  assert.deepEqual(blockedExternalRequests, [], 'No external network request may be made.');

  const primarySessionId = sessionCookie.slice('efhamny_session='.length);
  await prisma.session.update({ where: { id: primarySessionId }, data: { expiresAt: new Date(Date.now() - 1000) } });
  const expiredSessionResponse = await originalFetch(`${apiUrl}/api/auth/me`, {
    headers: { cookie: sessionCookie },
  });
  assert.equal(expiredSessionResponse.status, 401);

  const logoutResponse = await originalFetch(`${apiUrl}/api/auth/logout`, {
    method: 'POST',
    headers: { cookie: secondCookie },
  });
  assert.equal(logoutResponse.status, 200);
  const revokedSessionResponse = await originalFetch(`${apiUrl}/api/auth/me`, {
    headers: { cookie: secondCookie },
  });
  assert.equal(revokedSessionResponse.status, 401);

  const studentDelegate = prisma.student;
  const originalFindUnique = studentDelegate.findUnique;
  Object.defineProperty(studentDelegate, 'findUnique', {
    configurable: true,
    value: () => Promise.reject(new Error('Synthetic database failure.')),
  });
  try {
    const databaseFailureResponse = await originalFetch(`${apiUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'synthetic@example.test', password: 'synthetic-test-password' }),
    });
    assert.equal(databaseFailureResponse.status, 500);
    assert.deepEqual(await databaseFailureResponse.json(), { error: 'حدث خطأ داخلي. حاول مرة أخرى.' });
  } finally {
    Object.defineProperty(studentDelegate, 'findUnique', { configurable: true, value: originalFindUnique });
  }
});
