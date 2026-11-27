# EFHAMNY

EFHAMNY is an educational AI platform focused on Egyptian school curricula.

This repository is organized as a monorepo with separate frontend and backend applications:

- `/web` — React + Vite + TypeScript + Tailwind frontend
- `/server` — Express + TypeScript + Prisma + SQLite backend

## Prerequisites

- Node.js 18+
- npm 9+

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```

2. Copy the environment example for the backend:
   ```bash
   copy .env.example server/.env
   ```
   On macOS/Linux:
   ```bash
   cp .env.example server/.env
   ```

3. Generate Prisma client:
   ```bash
   npm run prisma:generate
   ```

## Run locally

Start the backend:
```bash
npm run dev:server
```

Start the frontend:
```bash
npm run dev:web
```

## Build for production

```bash
npm run build:web
npm run build:server
```

## Health check

The backend exposes a health endpoint at:

```http
GET http://localhost:4000/api/health
```

## Current stage

This stage includes:

- React + Vite + Tailwind frontend foundation
- Express API with health check endpoint
- Prisma + SQLite configuration
- Arabic RTL landing page for EFHAMNY
- project structure for future app features

No authentication, quizzes, AI chat, uploads, or paid services are included yet.
