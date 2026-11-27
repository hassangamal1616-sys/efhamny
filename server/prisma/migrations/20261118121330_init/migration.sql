no/*
  Warnings:

  - You are about to drop the column `gradeId` on the `Subject` table. All the data in the column will be lost.
  - Made the column `studentId` on table `Conversation` required. This step will fail if there are existing NULL values in that column.
  - Added the required column `email` to the `Student` table without a default value. This is not possible if the table is not empty.
  - Added the required column `passwordHash` to the `Student` table without a default value. This is not possible if the table is not empty.
  - Added the required column `updatedAt` to the `Student` table without a default value. This is not possible if the table is not empty.
  - Added the required column `educationalSystem` to the `Subject` table without a default value. This is not possible if the table is not empty.
  - Added the required column `grade` to the `Subject` table without a default value. This is not possible if the table is not empty.
  - Added the required column `stage` to the `Subject` table without a default value. This is not possible if the table is not empty.

*/
-- EFHAMNY data-preserving migration.
-- CreateTable
CREATE TABLE "Session" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "studentId" INTEGER NOT NULL,
    "expiresAt" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Session_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "Student" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "StudentSubjectState" (
    "studentId" INTEGER NOT NULL,
    "subjectId" TEXT NOT NULL,
    "studied" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" DATETIME NOT NULL,
    PRIMARY KEY ("studentId", "subjectId"),
    CONSTRAINT "StudentSubjectState_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "Student" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "StudentSubjectState_subjectId_fkey" FOREIGN KEY ("subjectId") REFERENCES "Subject" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "Attachment" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "conversationId" INTEGER NOT NULL,
    "fileName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "storagePath" TEXT NOT NULL,
    "extractedText" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Attachment_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;

CREATE TABLE "new_Conversation" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "title" TEXT NOT NULL DEFAULT 'محادثة جديدة',
    "studentId" INTEGER NOT NULL,
    "gradeId" TEXT,
    "subjectId" TEXT,
    "lessonId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Conversation_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "Student" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Conversation_gradeId_fkey" FOREIGN KEY ("gradeId") REFERENCES "Grade" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Conversation_subjectId_fkey" FOREIGN KEY ("subjectId") REFERENCES "Subject" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Conversation_lessonId_fkey" FOREIGN KEY ("lessonId") REFERENCES "Lesson" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Conversation" ("id", "title", "studentId", "gradeId", "subjectId", "lessonId", "createdAt", "updatedAt")
SELECT "id", 'محادثة جديدة', COALESCE("studentId", (SELECT MIN("id") FROM "Student")), "gradeId", "subjectId", "lessonId", "createdAt", "updatedAt"
FROM "Conversation";
DROP TABLE "Conversation";
ALTER TABLE "new_Conversation" RENAME TO "Conversation";

CREATE TABLE "new_Message" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "conversationId" INTEGER NOT NULL,
    "role" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Message_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_Message" ("id", "conversationId", "role", "content", "createdAt") SELECT "id", "conversationId", "role", "content", "createdAt" FROM "Message";
DROP TABLE "Message";
ALTER TABLE "new_Message" RENAME TO "Message";

CREATE TABLE "new_Student" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "educationalSystem" TEXT,
    "educationalStage" TEXT,
    "grade" TEXT,
    "track" TEXT,
    "academicYear" TEXT NOT NULL DEFAULT '2026/2027',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
INSERT INTO "new_Student" ("id", "name", "email", "passwordHash", "educationalSystem", "educationalStage", "grade", "track", "academicYear", "createdAt", "updatedAt")
SELECT "id", "name", 'legacy-' || "id" || '@efhamny.local', 'LEGACY_ACCOUNT_NO_PASSWORD', NULL, NULL, "grade", NULL, '2026/2027', "createdAt", "createdAt"
FROM "Student";
DROP TABLE "Student";
ALTER TABLE "new_Student" RENAME TO "Student";
CREATE UNIQUE INDEX "Student_email_key" ON "Student"("email");

CREATE TABLE "new_Subject" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "educationalSystem" TEXT NOT NULL,
    "stage" TEXT NOT NULL,
    "grade" TEXT NOT NULL,
    "track" TEXT,
    "verified" BOOLEAN NOT NULL DEFAULT false,
    "sourceNote" TEXT
);
INSERT INTO "new_Subject" ("id", "name", "educationalSystem", "stage", "grade", "track", "verified", "sourceNote")
SELECT "id", "name", 'needs-verification', 'needs-verification', 'needs-verification', NULL, false, 'Legacy subject retained; official grade mapping requires verification.'
FROM "Subject";
DROP TABLE "Subject";
ALTER TABLE "new_Subject" RENAME TO "Subject";

PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
