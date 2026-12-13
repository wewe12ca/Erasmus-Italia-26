// Función serverless de Vercel: único punto de entrada del navegador al
// servidor. Recibe POST { action, args } y despacha a server/actions.ts,
// donde se comprueba la sesión de Supabase y se firman las URLs privadas
// de Cloudinary. Las claves secretas viven en las variables de entorno
// de Vercel y nunca llegan al navegador.
//
// GET /api/actions responde solo si la configuración está completa (sin
// ningún valor secreto), para comprobar el despliegue.

import { ActionError, authConfig, runAction } from "../server/actions.js";

type ApiRequest = {
  method?: string;
  body?: unknown;
};

type ApiResponse = {
  status: (code: number) => ApiResponse;
  json: (body: unknown) => void;
  setHeader: (name: string, value: string) => void;
};

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "GET") {
    res.status(200).json({ ok: true, ...authConfig() });
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({ error: "Método no permitido." });
    return;
  }

  let body: unknown = req.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body) as unknown;
    } catch {
      res.status(400).json({ error: "Revisa los datos e inténtalo de nuevo." });
      return;
    }
  }
  const record =
    body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  const action = typeof record?.action === "string" ? record.action : "";
  if (!action) {
    res.status(400).json({ error: "Revisa los datos e inténtalo de nuevo." });
    return;
  }

  try {
    const result = await runAction(action, record?.args ?? {});
    res.status(200).json(result ?? { ok: true });
  } catch (error) {
    if (error instanceof ActionError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    console.error("Error inesperado en /api/actions", error);
    res
      .status(500)
      .json({ error: "Algo ha fallado en el servidor. Inténtalo de nuevo en un momento." });
  }
}
