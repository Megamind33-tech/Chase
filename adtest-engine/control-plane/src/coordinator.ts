import { DurableObject } from 'cloudflare:workers';

// Single coordination point: pending run queue, exclusive leases, stop flags.
// Strongly consistent so two runners can never lease the same run.
export class RunCoordinator extends DurableObject {
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url); const s = this.ctx.storage;
    const body = req.method === 'POST' ? await req.json<any>() : {};
    const pending: string[] = (await s.get('pending')) ?? [];
    switch (url.pathname) {
      case '/enqueue': if (!pending.includes(body.runId)) pending.push(body.runId); await s.put('pending', pending); return Response.json({ ok: true, depth: pending.length });
      case '/lease': {
        let runId: string | undefined;
        while ((runId = pending.shift())) { if (!(await s.get(`stop:${runId}`))) break; }
        await s.put('pending', pending);
        if (runId) await s.put(`lease:${runId}`, { runnerId: body.runnerId, at: Date.now() });
        return Response.json({ runId: runId ?? null });
      }
      case '/stop': await s.put(`stop:${body.runId}`, body.reason ?? 'stopped'); return Response.json({ ok: true });
      case '/stopflag': { const r = await s.get<string>(`stop:${url.searchParams.get('run')}`); return Response.json({ stop: !!r, reason: r ?? null }); }
      case '/state': return Response.json({ pending });
    }
    return new Response('not found', { status: 404 });
  }
}
