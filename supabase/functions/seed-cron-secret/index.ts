import postgres from "npm:postgres@3.4.7";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") {
    return json(405, { ok: false });
  }

  const cronSecret = Deno.env.get("CRON_SECRET") ?? "";
  if (!/^[0-9a-fA-F]{64}$/.test(cronSecret)) {
    return json(400, { ok: false });
  }

  const databaseUrl = Deno.env.get("SUPABASE_DB_URL");
  if (!databaseUrl) {
    return json(500, { ok: false });
  }

  let sql: ReturnType<typeof postgres> | undefined;

  try {
    sql = postgres(databaseUrl, { max: 1 });

    const createdRows = await sql`
      SELECT vault.create_secret(
        ${cronSecret},
        'pipnosis_cron_secret',
        'x-cron-secret for Pipnosis scheduled edge functions'
      )
      WHERE NOT EXISTS (
        SELECT 1
        FROM vault.secrets
        WHERE name = 'pipnosis_cron_secret'
      )
    `;

    const secretRows = await sql<{ decrypted_secret: string }[]>`
      SELECT decrypted_secret
      FROM vault.decrypted_secrets
      WHERE name = 'pipnosis_cron_secret'
      LIMIT 1
    `;

    const decryptedSecret = secretRows[0]?.decrypted_secret;
    if (typeof decryptedSecret !== "string") {
      return json(500, { ok: false });
    }

    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(decryptedSecret),
    );
    const fingerprint = Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("")
      .slice(0, 12);

    return json(200, {
      ok: true,
      created: createdRows.length > 0,
      len: decryptedSecret.length,
      fingerprint,
    });
  } catch {
    return json(500, { ok: false });
  } finally {
    if (sql) {
      await sql.end({ timeout: 5 });
    }
  }
});
