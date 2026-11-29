// CCIP-2026-1129C: Netlify → Bolt migration (autonomous-wellness-monitor).
// Port of netlify/functions/autonomous-wellness-monitor.ts to Deno Edge Function.
// Scheduled by pg_cron every 15 minutes (net.http_post with anon key).
// Trigger evaluation logic is deterministic and preserved verbatim.

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

const OPENAI_API_KEY = Deno.env.get("OPENAI_API_KEY")!;
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const supabaseHeaders = {
  'Authorization': `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
  'apikey': SUPABASE_SERVICE_ROLE_KEY,
  'Content-Type': 'application/json'
};

const MAX_EXECUTION_TIME_MS = 110000; // 110s — safe under the edge function window

interface OpenPosition {
  id: string;
  user_id: string;
  goal_session_id: string;
  symbol: string;
  direction: 'buy' | 'sell';
  entry_price: number;
  stop_loss: number;
  take_profit: number;
  opened_at?: string;
  created_at: string;
  mid_trade_plan?: any;
  alpha_reasoning_snapshot?: any;
  ai_reasoning?: string;
  thesis_status?: string | null;
  last_alpha_recheck_at?: string | null;
}

interface TriggerResult {
  fired: boolean;
  triggerType: string | null;
  rMultiple: number;
  drawdownPercent: number;
  thesisIntactBefore: boolean;
  minutesInTrade: number;
  currentPrice: number;
  urgencyScore: number;
}

interface WellnessResult {
  positionId: string;
  symbol: string;
  triggerType: string | null;
  rMultiple: number;
  drawdownPercent: number;
  minutesInTrade: number;
  alphaCalledResult?: string;
  alphaVerdict?: string;
  actionTaken: boolean;
}

function getCurrentPrice(symbol: string, bid: number, ask: number, direction: 'buy' | 'sell'): number {
  return direction === 'buy' ? bid : ask;
}

function evaluateTriggers(position: OpenPosition, currentPrice: number): TriggerResult {
  const isLong = position.direction === 'buy';
  const risk = Math.abs(position.entry_price - position.stop_loss);
  if (risk === 0) {
    return { fired: false, triggerType: null, rMultiple: 0, drawdownPercent: 0, thesisIntactBefore: true, minutesInTrade: 0, currentPrice, urgencyScore: 0 };
  }

  const priceDiff = isLong
    ? (currentPrice - position.entry_price)
    : (position.entry_price - currentPrice);
  const rMultiple = priceDiff / risk;
  const distanceToSL = Math.abs(currentPrice - position.stop_loss);
  const slProximity = distanceToSL / risk;
  const drawdownPercent = Math.max(0, (-rMultiple) * 100);
  const totalTPDistance = Math.abs(position.take_profit - position.entry_price);
  const distanceToTP = Math.abs(currentPrice - position.take_profit);
  const tpProgress = totalTPDistance > 0 ? 1 - (distanceToTP / totalTPDistance) : 0;

  const openedAt = position.opened_at || position.created_at;
  const minutesInTrade = (Date.now() - new Date(openedAt).getTime()) / 1000 / 60;

  const plan = position.mid_trade_plan
    ? (typeof position.mid_trade_plan === 'string'
        ? JSON.parse(position.mid_trade_plan)
        : position.mid_trade_plan)
    : null;

  const invalidationPrice = plan?.invalidation_price ?? position.stop_loss;
  const thesisIntactBefore = isLong
    ? currentPrice > invalidationPrice
    : currentPrice < invalidationPrice;

  const expectedDuration = plan?.expected_duration_minutes ?? 90;

  if (slProximity < 0.15) {
    return { fired: true, triggerType: 'near_sl', rMultiple, drawdownPercent, thesisIntactBefore, minutesInTrade, currentPrice, urgencyScore: 95 };
  }
  if (drawdownPercent >= 70) {
    return { fired: true, triggerType: 'severe_drawdown', rMultiple, drawdownPercent, thesisIntactBefore, minutesInTrade, currentPrice, urgencyScore: 90 };
  }
  if (drawdownPercent >= 50) {
    return { fired: true, triggerType: 'moderate_drawdown', rMultiple, drawdownPercent, thesisIntactBefore, minutesInTrade, currentPrice, urgencyScore: 75 };
  }
  if (tpProgress >= 0.90) {
    return { fired: true, triggerType: 'near_tp', rMultiple, drawdownPercent, thesisIntactBefore, minutesInTrade, currentPrice, urgencyScore: 60 };
  }
  if (rMultiple >= 2.0) {
    return { fired: true, triggerType: 'trail_sl_2r', rMultiple, drawdownPercent, thesisIntactBefore, minutesInTrade, currentPrice, urgencyScore: 70 };
  }
  if (tpProgress >= 0.70) {
    return { fired: true, triggerType: 'tp_70_percent', rMultiple, drawdownPercent, thesisIntactBefore, minutesInTrade, currentPrice, urgencyScore: 55 };
  }
  if (minutesInTrade > 20 && rMultiple > 0.1 && rMultiple < 0.8 && tpProgress < 0.40) {
    return { fired: true, triggerType: 'momentum_dying', rMultiple, drawdownPercent, thesisIntactBefore, minutesInTrade, currentPrice, urgencyScore: 55 };
  }
  if (minutesInTrade > expectedDuration * 2 && rMultiple < 0) {
    return { fired: true, triggerType: 'time_exceeded_2x', rMultiple, drawdownPercent, thesisIntactBefore, minutesInTrade, currentPrice, urgencyScore: 50 };
  }
  if (rMultiple <= -0.50) {
    return { fired: true, triggerType: 'drawdown_0.50R', rMultiple, drawdownPercent, thesisIntactBefore, minutesInTrade, currentPrice, urgencyScore: 60 };
  }

  return { fired: false, triggerType: null, rMultiple, drawdownPercent, thesisIntactBefore, minutesInTrade, currentPrice, urgencyScore: 0 };
}

function shouldEscalateToAlpha(triggerType: string | null, drawdownPercent: number, rMultiple: number): boolean {
  if (!triggerType) return false;
  if (['near_sl', 'severe_drawdown', 'moderate_drawdown', 'momentum_dying'].includes(triggerType)) return true;
  if (['time_exceeded_2x'].includes(triggerType) && rMultiple < 0) return true;
  if (['near_tp', 'trail_sl_2r'].includes(triggerType) && rMultiple > 0) return true;
  if (triggerType === 'drawdown_0.50R' && drawdownPercent >= 45) return true;
  return false;
}

function isRateLimited(lastRecheckAt: string | null, triggerType: string): boolean {
  if (!lastRecheckAt) return false;
  if (['near_sl', 'severe_drawdown'].includes(triggerType)) return false;
  const lastCheck = new Date(lastRecheckAt).getTime();
  const minutesSinceLastCheck = (Date.now() - lastCheck) / 1000 / 60;
  return minutesSinceLastCheck < 15;
}

async function callAlphaReanalysis(
  position: OpenPosition,
  trigger: TriggerResult
): Promise<{ verdict: string; thesisStatus: string; confidence: number; alphaReasoning: string; userMessage: string; tokensUsed: number; model: string }> {
  const plan = position.mid_trade_plan
    ? (typeof position.mid_trade_plan === 'string'
        ? JSON.parse(position.mid_trade_plan)
        : position.mid_trade_plan)
    : null;

  let answerSheet: any = null;
  if (position.alpha_reasoning_snapshot) {
    try {
      const raw = typeof position.alpha_reasoning_snapshot === 'string'
        ? JSON.parse(position.alpha_reasoning_snapshot)
        : position.alpha_reasoning_snapshot;
      if (raw?.answer_sheet) answerSheet = raw.answer_sheet;
    } catch {
      // ignore
    }
  }

  const useFullModel = ['near_sl', 'severe_drawdown'].includes(trigger.triggerType ?? '') && trigger.drawdownPercent >= 70;
  const model = useFullModel ? 'gpt-4o' : 'gpt-4o-mini';
  const maxTokens = useFullModel ? 250 : 200;

  const directionWord = position.direction === 'buy' ? 'LONG' : 'SHORT';

  const triggerDescriptions: Record<string, string> = {
    near_sl: 'Price is extremely close to the stop loss (< 15% buffer remaining)',
    severe_drawdown: 'Severe drawdown — price is 70%+ toward the stop loss',
    moderate_drawdown: 'Moderate drawdown — price is 50-69% toward the stop loss',
    momentum_dying: 'Momentum appears to be dying — price not progressing toward TP despite being in profit',
    near_tp: 'Take profit is 90%+ complete — final stretch, consider securing gains',
    trail_sl_2r: 'Trade at +2R profit — strong trail opportunity',
    tp_70_percent: 'Trade 70% to TP — consider protecting gains',
    time_exceeded_2x: 'Trade has been running 2x its expected duration without completing',
    drawdown_0_50R: 'Trade has pulled back to -0.50R',
  };

  const triggerDesc = triggerDescriptions[trigger.triggerType ?? ''] ?? trigger.triggerType;

  const lines: string[] = [
    `TRIGGER: ${(trigger.triggerType ?? '').toUpperCase()}`,
    `What happened: ${triggerDesc}`,
    '',
    'CURRENT TRADE STATE:',
    `  Symbol: ${position.symbol} | Direction: ${directionWord}`,
    `  Entry: ${position.entry_price} | Current: ${trigger.currentPrice}`,
    `  SL: ${position.stop_loss} | TP: ${position.take_profit}`,
    `  R-Multiple: ${trigger.rMultiple >= 0 ? '+' : ''}${trigger.rMultiple.toFixed(2)}R`,
    `  Drawdown: ${trigger.drawdownPercent.toFixed(0)}%`,
    `  Time in trade: ${Math.floor(trigger.minutesInTrade)} minutes`,
    '',
    'ORIGINAL TRADE THESIS:',
  ];

  if (plan) {
    lines.push(`  Setup: ${plan.setup_summary ?? 'unknown'}`);
    lines.push(`  Regime at entry: ${plan.regime_at_entry ?? 'unknown'}`);
    lines.push(`  Expected direction: ${plan.expected_direction ?? position.direction}`);
    lines.push(`  Invalidation price: ${plan.invalidation_price ?? position.stop_loss}`);
    if (plan.expected_duration_minutes) lines.push(`  Expected duration: ${plan.expected_duration_minutes} minutes`);
    if (plan.patterns?.htf) lines.push(`  HTF pattern: ${plan.patterns.htf}`);
    if (plan.patterns?.mtf) lines.push(`  MTF pattern: ${plan.patterns.mtf}`);
    if (plan.omega_consensus) lines.push(`  Omega consensus: ${plan.omega_consensus}`);
    if (plan.entry_narrative) lines.push(`  Entry narrative: ${plan.entry_narrative}`);
    if (plan.scalp_pattern && plan.scalp_pattern !== 'none') {
      lines.push(`  Scalp pattern: ${plan.scalp_pattern}`);
      if (plan.scalp_momentum_phase) lines.push(`  Momentum phase at entry: ${plan.scalp_momentum_phase}`);
    }
  }

  if (answerSheet) {
    lines.push('', 'PRE-TRADE ANSWER SHEET:');
    if (answerSheet.Q1_trend_alignment) lines.push(`  Trend alignment: ${answerSheet.Q1_trend_alignment}`);
    if (answerSheet.Q4_momentum_stage) lines.push(`  Momentum stage at entry: ${answerSheet.Q4_momentum_stage}`);
    if (answerSheet.Q5_failure_mode) lines.push(`  Primary failure mode: ${answerSheet.Q5_failure_mode} (${answerSheet.Q5_failure_probability ?? '?'}% probability)`);
  }

  if (position.ai_reasoning && position.ai_reasoning !== 'No reasoning recorded') {
    const truncated = position.ai_reasoning.length > 300
      ? position.ai_reasoning.slice(0, 300) + '...'
      : position.ai_reasoning;
    lines.push('', `ORIGINAL REASONING: ${truncated}`);
  }

  lines.push(
    '',
    'YOUR TASK: Re-evaluate whether the original thesis is still valid. Give a clear verdict.',
    '',
    'Return JSON only:',
    '{',
    '  "verdict": "HOLD|CLOSE_NOW|TAKE_PARTIAL|TRAIL_SL",',
    '  "thesis_status": "INTACT|WEAKENING|INVALIDATED",',
    '  "confidence": 0-100,',
    '  "alpha_reasoning": "1-2 sentence technical audit note",',
    '  "user_message": "2-3 sentence plain English message for the trader"',
    '}'
  );

  const systemPrompt = `You are Alpha — a professional trading AI monitoring a live trade.
Re-evaluate whether the original thesis is still valid given the trigger that fired.
Be direct and honest. Protect capital when the thesis is broken.
Return ONLY valid JSON.`;

  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${OPENAI_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model,
      temperature: 0.25,
      max_tokens: maxTokens,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: lines.join('\n') },
      ],
    })
  });

  if (!res.ok) {
    throw new Error(`OpenAI API error ${res.status}: ${(await res.text()).substring(0, 300)}`);
  }

  const completion = await res.json();
  const raw = completion.choices?.[0]?.message?.content ?? '{}';
  const tokensUsed = completion.usage?.total_tokens ?? 0;

  try {
    const cleaned = raw.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
    const parsed = JSON.parse(cleaned);
    const verdict = ['HOLD', 'CLOSE_NOW', 'TAKE_PARTIAL', 'TRAIL_SL'].includes(parsed.verdict)
      ? parsed.verdict : 'HOLD';
    const thesisStatus = ['INTACT', 'WEAKENING', 'INVALIDATED'].includes(parsed.thesis_status)
      ? parsed.thesis_status : 'INTACT';
    return {
      verdict,
      thesisStatus,
      confidence: Math.min(100, Math.max(0, parsed.confidence ?? 70)),
      alphaReasoning: parsed.alpha_reasoning ?? 'No reasoning',
      userMessage: parsed.user_message ?? 'Alpha reviewed the trade.',
      tokensUsed,
      model,
    };
  } catch {
    return {
      verdict: 'HOLD',
      thesisStatus: 'INTACT',
      confidence: 60,
      alphaReasoning: 'Parse failed',
      userMessage: 'Alpha reviewed the trade — holding.',
      tokensUsed,
      model,
    };
  }
}

async function logWellnessCheck(executionId: string, result: WellnessResult): Promise<void> {
  try {
    await fetch(`${SUPABASE_URL}/rest/v1/wellness_check_logs`, {
      method: 'POST',
      headers: supabaseHeaders,
      body: JSON.stringify({
        execution_id: executionId,
        position_id: result.positionId,
        symbol: result.symbol,
        drawdown_percent: result.drawdownPercent,
        current_pnl: 0,
        minutes_in_trade: result.minutesInTrade,
        trigger_level: result.triggerType ?? 'none',
        analysis_triggered: !!result.alphaVerdict,
        action_taken: result.actionTaken,
        created_at: new Date().toISOString(),
      })
    });
  } catch {
    // non-fatal
  }
}

async function handle(): Promise<Response> {
  const executionId = `wellness_${Date.now()}`;
  const startTime = Date.now();

  console.log(`[AutonomousWellness:${executionId}] Starting...`);

  if (!OPENAI_API_KEY) {
    return new Response(JSON.stringify({ success: false, error: 'OPENAI_API_KEY not configured', executionId }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  }

  try {
    const posRes = await fetch(
      `${SUPABASE_URL}/rest/v1/goal_session_trades?select=*&status=eq.open&entry_price=not.is.null&order=opened_at.asc`,
      { headers: supabaseHeaders }
    );
    const positions: OpenPosition[] = posRes.ok ? await posRes.json() : [];

    if (!posRes.ok) {
      console.error(`[AutonomousWellness:${executionId}] Fetch error:`, await posRes.text());
      return new Response(JSON.stringify({ success: false, error: 'Fetch failed', executionId }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    if (positions.length === 0) {
      return new Response(JSON.stringify({ success: true, message: 'No open positions', executionId, positionsChecked: 0 }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    console.log(`[AutonomousWellness:${executionId}] Checking ${positions.length} positions`);

    const symbols = Array.from(new Set(positions.map((p) => p.symbol)));
    const priceRes = await fetch(
      `${SUPABASE_URL}/rest/v1/realtime_prices?select=symbol,bid,ask&symbol=in.(${symbols.join(',')})&order=created_at.desc`,
      { headers: supabaseHeaders }
    );
    const priceRows: Array<{ symbol: string; bid: string; ask: string }> = priceRes.ok ? await priceRes.json() : [];

    const latestPrices = new Map<string, { bid: number; ask: number }>();
    for (const row of priceRows) {
      if (!latestPrices.has(row.symbol)) {
        latestPrices.set(row.symbol, { bid: parseFloat(row.bid), ask: parseFloat(row.ask) });
      }
    }

    let alphaCallCount = 0;
    let triggersDetected = 0;
    const results: WellnessResult[] = [];

    for (const position of positions) {
      if (Date.now() - startTime > MAX_EXECUTION_TIME_MS) {
        console.warn(`[AutonomousWellness:${executionId}] Timeout approaching — stopping`);
        break;
      }

      const prices = latestPrices.get(position.symbol);
      if (!prices) {
        results.push({
          positionId: position.id,
          symbol: position.symbol,
          triggerType: null,
          rMultiple: 0,
          drawdownPercent: 0,
          minutesInTrade: 0,
          actionTaken: false,
        });
        continue;
      }

      const currentPrice = getCurrentPrice(position.symbol, prices.bid, prices.ask, position.direction);
      const trigger = evaluateTriggers(position, currentPrice);

      const wellnessResult: WellnessResult = {
        positionId: position.id,
        symbol: position.symbol,
        triggerType: trigger.triggerType,
        rMultiple: trigger.rMultiple,
        drawdownPercent: trigger.drawdownPercent,
        minutesInTrade: trigger.minutesInTrade,
        actionTaken: false,
      };

      if (!trigger.fired || !trigger.triggerType) {
        results.push(wellnessResult);
        await logWellnessCheck(executionId, wellnessResult);
        continue;
      }

      triggersDetected++;

      if (!shouldEscalateToAlpha(trigger.triggerType, trigger.drawdownPercent, trigger.rMultiple)) {
        console.log(`[AutonomousWellness:${executionId}] ${position.symbol} trigger=${trigger.triggerType} — no Alpha escalation needed`);
        results.push(wellnessResult);
        await logWellnessCheck(executionId, wellnessResult);
        continue;
      }

      if (isRateLimited(position.last_alpha_recheck_at ?? null, trigger.triggerType)) {
        console.log(`[AutonomousWellness:${executionId}] ${position.symbol} — rate limited (last check < 15min)`);
        results.push(wellnessResult);
        await logWellnessCheck(executionId, wellnessResult);
        continue;
      }

      console.log(`[AutonomousWellness:${executionId}] ${position.symbol} trigger=${trigger.triggerType} rMultiple=${trigger.rMultiple.toFixed(2)} — calling Alpha`);
      alphaCallCount++;

      let alphaResult: Awaited<ReturnType<typeof callAlphaReanalysis>>;
      try {
        alphaResult = await callAlphaReanalysis(position, trigger);
      } catch (err) {
        console.error(`[AutonomousWellness:${executionId}] Alpha call failed for ${position.symbol}:`, err);
        results.push(wellnessResult);
        await logWellnessCheck(executionId, wellnessResult);
        continue;
      }

      console.log(`[AutonomousWellness:${executionId}] ${position.symbol} verdict=${alphaResult.verdict} thesis=${alphaResult.thesisStatus}`);

      try {
        await fetch(`${SUPABASE_URL}/rest/v1/rpc/record_trigger_fired`, {
          method: 'POST',
          headers: supabaseHeaders,
          body: JSON.stringify({
            p_trade_id: position.id,
            p_user_id: position.user_id,
            p_trigger_type: trigger.triggerType,
          })
        });
      } catch {
        // non-fatal
      }

      try {
        const urgency = trigger.urgencyScore >= 90 ? 'critical'
          : trigger.urgencyScore >= 70 ? 'high'
          : trigger.urgencyScore >= 50 ? 'medium'
          : 'low';

        const rpcRes = await fetch(`${SUPABASE_URL}/rest/v1/rpc/persist_alpha_recheck_verdict`, {
          method: 'POST',
          headers: supabaseHeaders,
          body: JSON.stringify({
            p_trade_id: position.id,
            p_user_id: position.user_id,
            p_goal_session_id: position.goal_session_id,
            p_trigger_type: trigger.triggerType,
            p_trigger_reason: trigger.triggerType,
            p_verdict: alphaResult.verdict,
            p_thesis_status: alphaResult.thesisStatus,
            p_confidence: alphaResult.confidence,
            p_alpha_reasoning: alphaResult.alphaReasoning,
            p_user_message: alphaResult.userMessage,
            p_urgency: urgency,
            p_current_price: trigger.currentPrice,
            p_r_multiple: trigger.rMultiple,
            p_drawdown_percent: trigger.drawdownPercent,
            p_minutes_in_trade: Math.floor(trigger.minutesInTrade),
            p_model_used: alphaResult.model,
            p_tokens_used: alphaResult.tokensUsed,
            p_should_notify: alphaResult.verdict !== 'HOLD',
            p_thesis_status_before: position.thesis_status ?? 'new',
          })
        });
        if (!rpcRes.ok) {
          console.error(`[AutonomousWellness:${executionId}] RPC persist failed:`, await rpcRes.text());
        }
      } catch (rpcErr) {
        console.error(`[AutonomousWellness:${executionId}] RPC persist failed:`, rpcErr);
      }

      wellnessResult.alphaVerdict = alphaResult.verdict;
      wellnessResult.alphaCalledResult = alphaResult.thesisStatus;
      wellnessResult.actionTaken = alphaResult.verdict !== 'HOLD';

      results.push(wellnessResult);
      await logWellnessCheck(executionId, wellnessResult);
    }

    const duration = Date.now() - startTime;
    const closeNowCount = results.filter(r => r.alphaVerdict === 'CLOSE_NOW').length;
    const weakenCount = results.filter(r => r.alphaCalledResult === 'WEAKENING').length;

    console.log(`[AutonomousWellness:${executionId}] Done in ${duration}ms — positions=${positions.length} triggers=${triggersDetected} alphaCalls=${alphaCallCount} closeNow=${closeNowCount}`);

    return new Response(JSON.stringify({
      success: true,
      executionId,
      positionsChecked: positions.length,
      triggersDetected,
      alphaCallsMade: alphaCallCount,
      closeNowSignals: closeNowCount,
      weakeningSignals: weakenCount,
      durationMs: duration,
      timestamp: new Date().toISOString(),
    }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  } catch (error) {
    console.error(`[AutonomousWellness:${executionId}] Critical error:`, error);
    return new Response(JSON.stringify({
      success: false,
      executionId,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  }
}

// AUTH-FIX 2026-11-29 (Pipnosis audit): this function is meant to be called ONLY by pg_cron.
// The public anon key is shipped in the website, so "has the anon key" is not authentication.
// pg_cron now sends a shared secret in the x-cron-secret header (value stored in Supabase Vault
// as 'pipnosis_cron_secret'); the same value must be set as the CRON_SECRET edge-function secret.
// Fails closed: if CRON_SECRET is missing, every call is rejected.
function cronAuthFailure(req: Request): Response | null {
  const expected = Deno.env.get('CRON_SECRET') ?? '';
  const got = req.headers.get('x-cron-secret') ?? '';
  let diff = expected.length === got.length ? 0 : 1;
  for (let i = 0; i < Math.max(expected.length, got.length); i++) {
    diff |= (expected.charCodeAt(i) || 0) ^ (got.charCodeAt(i) || 0);
  }
  if (expected.length >= 32 && diff === 0) return null;
  return new Response(JSON.stringify({ error: 'Unauthorized' }), {
    status: 401,
    headers: { 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  const cronDenied = cronAuthFailure(req);
  if (cronDenied) return cronDenied;
  return handle();
});