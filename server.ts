import 'dotenv/config';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import calendarEventsRouter from './src/routes/calendarEvents.ts';
import goalsRouter from './src/routes/goals.ts';
import habitsRouter, { habitLogsRouter } from './src/routes/habits.ts';
import meRouter from './src/routes/me.ts';
import projectsRouter from './src/routes/projects.ts';
import routinesRouter from './src/routes/routines.ts';
import statisticsRouter from './src/routes/statistics.ts';
import tasksRouter from './src/routes/tasks.ts';
import thinkRouter from './src/routes/think.ts';
import workoutsRouter from './src/routes/workouts.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServer() {
  const app = express();
  const port = Number(process.env.PORT) || 3000;
  const isProduction = process.env.NODE_ENV === 'production';

  const defaultJsonParser = express.json({ limit: '1mb' });

  // Keep global JSON limit at 1mb; POST /api/think/voice/transcribe parses up to 6mb
  // after requireAuth inside thinkRouter so unauthenticated large uploads fail fast.
  app.use((req: Request, res: Response, next: NextFunction) => {
    const normalizedPath = req.path.replace(/\/+$/, '');
    if (req.method === 'POST' && normalizedPath === '/api/think/voice/transcribe') {
      next();
      return;
    }
    defaultJsonParser(req, res, next);
  });

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ status: 'ok', service: 'marly-api' });
  });

  app.use('/api/me', meRouter);
  app.use('/api/tasks', tasksRouter);
  app.use('/api/calendar-events', calendarEventsRouter);
  app.use('/api/projects', projectsRouter);
  app.use('/api/goals', goalsRouter);
  app.use('/api/habits', habitsRouter);
  app.use('/api/habit-logs', habitLogsRouter);
  app.use('/api/workouts', workoutsRouter);
  app.use('/api/routines', routinesRouter);
  app.use('/api/statistics', statisticsRouter);
  app.use('/api/think', thinkRouter);

  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API endpoint not found' });
  });

  // Malformed JSON and payload-size guard covering both global 1mb and route-local 6mb parsers
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (req.path.startsWith('/api')) {
      const errObj = err as { type?: string; status?: number } | null;
      if (err instanceof SyntaxError && 'body' in err) {
        res.status(400).json({ error: 'Invalid JSON request body' });
        return;
      }
      if (errObj?.type === 'entity.too.large' || errObj?.status === 413) {
        res.status(413).json({ error: 'Request payload exceeds the allowed size limit.' });
        return;
      }
    }
    next(err);
  });

  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`Marly server listening on http://0.0.0.0:${port}`);
  });
}

startServer().catch((error) => {
  console.error('Failed to start Marly server:', error);
  process.exit(1);
});
