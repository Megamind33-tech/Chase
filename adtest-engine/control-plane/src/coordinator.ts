import { DurableObject } from 'cloudflare:workers';

// Single coordination point: separate exclusive queues for load tests and autonomous journeys.
export class RunCoordinator extends DurableObject {
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url); const s = this.ctx.storage;
    const body = req.method === 'POST' ? await req.json<any>() : {};
    const pending: string[] = (await s.get('pending')) ?? [];
    const autonomous: string[] = (await s.get('autonomous_pending')) ?? [];
    switch (url.pathname) {
      case '/enqueue': if (!pending.includes(body.runId)) pending.push(body.runId); await s.put('pending', pending); return Response.json({ ok: true, depth: pending.length });
      case '/lease': {
        let runId: string | undefined;
        while ((runId = pending.shift())) { if (!(await s.get(`stop:${runId}`))) break; }
        await s.put('pending', pending);
        if (runId) await s.put(`lease:${runId}`, { runnerId: body.runnerId, at: Date.now() });
        return Response.json({ runId: runId ?? null });
      }
      case '/autonomous/enqueue':
        if (!autonomous.includes(body.runId)) autonomous.push(body.runId);
        await s.put('autonomous_pending', autonomous);
        return Response.json({ ok: true, depth: autonomous.length });
      case '/autonomous/lease': {
        let runId: string | undefined;
        while ((runId = autonomous.shift())) { if (!(await s.get(`autonomous_stop:${runId}`))) break; }
        await s.put('autonomous_pending', autonomous);
        if (runId) await s.put(`autonomous_lease:${runId}`, { runnerId: body.runnerId, at: Date.now() });
        return Response.json({ runId: runId ?? null });
      }
      case '/autonomous/stop':
        await s.put(`autonomous_stop:${body.runId}`, body.reason ?? 'stopped');
        return Response.json({ ok: true });
      case '/autonomous/stopflag': {
        const r = await s.get<string>(`autonomous_stop:${url.searchParams.get('run')}`);
        return Response.json({ stop: !!r, reason: r ?? null });
      }
      case '/stop': await s.put(`stop:${body.runId}`, body.reason ?? 'stopped'); return Response.json({ ok: true });
      case '/stopflag': { const r = await s.get<string>(`stop:${url.searchParams.get('run')}`); return Response.json({ stop: !!r, reason: r ?? null }); }
      case '/state': return Response.json({ pending, autonomous_pending: autonomous });
    }
    return new Response('not found', { status: 404 });
  }
}
