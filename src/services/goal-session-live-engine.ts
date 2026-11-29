/**
 * Goal Session Live Trading Engine
 *
 * Real-time trading engine for Goal Mode using event-based LLM architecture
 * Streams live candles, detects triggers with Flow V2, evaluates with LLM
 * Manages positions and executes trades based on goal session configuration
 */

import { LIGHT_MODEL } from '../config/llm-models';
import { supabase } from '../lib/supabase';
import type { RealtimeChannel } from '@supabase/supabase-js';
import SystemTableRPCWrapper from './system-table-rpc-wrapper';
import { TRADING_CONSTANTS } from '../config/trading-constants';
import { eventBasedLLMEngine, EventBasedEngineConfig, SimulatedTrade } from './event-based-llm-engine';
import { localSessionMemory } from './local-session-memory';
import { PIPNOSIS_CORE_RULES } from '../lib/pipnosis-core-rules';
import { alphaTradeExecutor } from './alpha-trade-executor';
import { midTradeTriggerDetector, type MarketConditions } from './mid-trade-trigger-detector';
import { llmMidTradeEvaluator } from './llm-mid-trade-evaluator';
import { logger, LogCategory, LogLevel } from '../lib/logger';
import { openAIClient } from './openai-client';
import { normalizeTimeframeToDb, generateTimeframe, type Timeframe } from '../utils/timeframe-utils';
import { multiSymbolScanner } from './multi-symbol-scanner';
import { multiSymbolSnapshotBuilder, type SymbolSnapshot } from './multi-symbol-snapshot-builder';
import { alphaOmegaOrchestrator, type FullMarketState } from './alpha-omega-orchestrator';
import { bestSymbolSelector } from './best-symbol-selector';
import { getDefaultWatchlist } from '../config/watchlist';
import { TraderScore } from './ai-identity';
import { calculateDollarPerPip, calculatePipDistance, calculateGoalAwareLotSize, calculateLotSizeFromDollarRisk, calculateAndValidateRR, getCurrencyPipInfo, formatCurrencyPrice } from '../utils/currencyHelpers';
import { createTradeContext, roundAlphaDecisionPrices } from '../utils/tradeMath';
import { getRiskPercentage } from '../config/risk-levels';
import { ALPHA_IDENTITY } from '../config/alpha-identity';
import { postTradeAnalyzer } from './post-trade-analyzer';
import { hasAnyOpenMarket, isSymbolMarketOpen, getEstimationReferenceSymbol, calculateSessionContext } from '../utils/marketHours';
import { scanResultsManager, type ScanCandidate } from './scan-results-manager';
import { weekendProtectionService } from './weekend-protection-service';
import { marketScheduleService } from './market-schedule-service';
import { goalIntelligenceClassifier, GoalClassification } from './goal-intelligence-classifier';
import type { TradingMode } from '../config/execution-eligibility';
import { executionStyleResolver } from './execution-style-resolver';
import { GoalFeasibilityResolver } from './goal-feasibility-resolver';
import { AlphaDownshiftEvaluator } from './alpha-downshift-evaluator';
import type { DownshiftProposal } from '../types/goal-feasibility';
// alphaExecutionPlanner REMOVED (CCIP 2026-02-16): Alpha is sole TP authority
// Goal session engine no longer computes its own TP1/TP2 values.
import { getActiveEntryIntent, type EntryIntentData } from './entry-intent-monitor-mode';
import { entryThesisMemoryService } from './entry-thesis-memory-service';
import { alphaThoughtStream } from './alpha-thought-stream';
import { MarketDataService } from './market-data-service';
import { CCIPTradeExecutionTracker } from './ccip-trade-execution-tracker';
import { CCIPConfidenceGateAdjustment } from './ccip-confidence-gate-adjustment';
// goalAdvisoryCoordinator import removed - dual TP calculation removed (CCIP 2026-02-16)
// CCIP (2026-02-17): detectConstraintSandwich, getViableStyles imports removed.
// Envelope bounds are the sole style wall authority. Noise floor is advisory only.
import { safeExtractATRValue } from '../types/atr';
import { alphaLearningTracker } from './alpha-learning-tracker';
import { computeTPS } from './trade-priority-score';
import type { TPSCandidate } from '../types/tps';
import { getCouncilTimeoutMs } from '../config/concurrent-execution-config';
import { resolveExecutionMode, type MonitorRequiredDetails } from './execution-mode-resolver';

export interface GoalSessionLiveConfig {
  goalSessionId: string;
  userId: string;
  symbol: string; // Kept for backward compatibility, but watchlist is now primary
  watchlist?: string[]; // Multi-symbol watchlist (e.g., ['EURUSD', 'XAUUSD', 'GBPUSD'])
  timeframe: string;
  useLLM: boolean;
  riskMode: 'low' | 'medium' | 'high';
  maxConcurrentTrades: number;
  initialBalance: number;
  autoExecute: boolean;
  // CCIP-2026-0410A: minConfidence removed. Alpha executes on structural edge, no threshold gate.
  dollarRisk?: number; // Fixed dollar risk for Trade Styles system
  tradeStyle?: string; // Trade style (Sniper, Scalper, Day Trader, Swing Trader)
  specificSymbols?: string[]; // Runtime override: narrow scan to this subset of watchlist symbols
  cardSignal?: Record<string, unknown>; // Pre-selected IM card signal to inject into Alpha reasoning
  // CCIP-MULTI-TRADE-TOP-N: mirrors goal_sessions.max_concurrent_trades > 1.
  // When true: early-exit is suppressed in orchestrator, top N pairs are executed
  // in a single cycle instead of one-per-cycle. SSOT: set from maxConcurrentTrades.
  multiTradeMode?: boolean;
}

export interface NoTradeRejectionContext {
  currentStyle: string;
  constraintSandwichSymbols: { symbol: string; noiseFloor: number; slMax: number }[];
  suggestedStyles: string[];
  hasWeakConsensus: boolean;
  symbolReasons: {
    symbol: string;
    action: string;
    reasoning: string;
    confidence: number;
    // CCIP-2026-0410A: BLOCKED_BY_FLOOR retired.
    execution_status?: 'EXECUTED' | 'NO_TRADE_GENUINE' | 'NO_TRADE_LEAN';
    directional_lean?: 'BUY_LEAN' | 'SELL_LEAN' | 'NEUTRAL';
    lean_confidence?: number;
    // CCIP-2026-0415: Decision origin classification â€” makes NO_TRADE self-documenting in the UI.
    decision_origin?: string;
    alpha_original_action?: 'BUY' | 'SELL';
    alpha_original_confidence?: number;
    alpha_original_reasoning?: string;
    // CCIP-2026-0415B: Alpha's raw confidence tier text (e.g. 'cautious', 'moderate') â€” displayed
    // alongside the numeric value so users see both the label and the converted number.
    confidence_tier?: string;
    // CCIP-2026-0427B: Wait-intent suppressed because Entry Monitor is off.
    wait_intent_available_for_monitor_off?: boolean;
    wait_intent_metadata?: {
      original_entry_mode: 'wait_pullback' | 'push_confirmation';
      entry_zone_min?: number;
      entry_zone_max?: number;
      invalidation_price?: number;
      wait_reasoning?: string;
    };
  }[];
  summary: string;
}

export interface LiveTradeSignal {
  goalSessionId: string;
  symbol: string;
  direction: 'buy' | 'sell';
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  positionSize: number;
  confidence: number;
  reasoning: string;
  triggerType: string;
  timestamp: Date;
}

export interface LiveEngineStatus {
  isRunning: boolean;
  sessionId: string | null;
  currentSymbol: string | null;
  lastCandleTime: Date | null;
  triggersDetected: number;
  llmCallsMade: number;
  tradesExecuted: number;
  openTrades: number;
  currentBalance: number;
  uptime: number;
}

class GoalSessionLiveEngine {
  private activeSession: string | null = null;
  private config: GoalSessionLiveConfig | null = null;
  private openTrades: SimulatedTrade[] = [];
  private pollingInterval: NodeJS.Timeout | null = null;
  private sessionStartTime: Date | null = null;
  private lastProcessedCandleTime: Date | null = null;
  private scanCount = 0;
  private lastAIUpdateTime = 0;
  private processingLock = false;
  private monitoringModeMessageSent = false;
  private lastAIMessageContent = '';
  private lastMarketState = { price: 0, trend: '', rsi: 0 };
  private timeframeExpired = false;
  private allowNewTrades = true;
  private tradesOpenAtExpiration = 0;
  private goalClassification: GoalClassification | null = null;
  private isStopping = false; // RACE CONDITION FIX: Track session shutdown state
  private scanCompleteNoTrade = false; // SSOT: Halt polling after full scan finds no executable trades
  private tradeExecutedInSession = false; // GOVERNANCE: Once a trade executes, no more scanning allowed
  private hasActiveEntryIntent = false; // ENTRY-MONITOR-GUARD: Prevents NO_TRADE event and re-scanning while entry monitor is waiting for zone

  // CCIP-2026-0510D: STALE-DATA-RETRY â€” count consecutive cycles where every symbol
  // aborted pre-Alpha for stale data (cold-start / weekend warm-up). Only after
  // MAX_STALE_DATA_RETRIES consecutive stale cycles do we give up and close the session.
  private consecutiveStaleDataCycles = 0;
  private readonly MAX_STALE_DATA_RETRIES = 3;

  // CCIP-2026-0519B: EXECUTION-FAILURE-HALT â€” count consecutive scan cycles where
  // Alpha found trades but ALL execution attempts failed (deviation blocks, validation
  // errors, etc). After MAX_CONSECUTIVE_EXECUTION_FAILURES, halt permanently to prevent
  // infinite API-cost loops. Resets to 0 on any successful execution.
  private consecutiveExecutionFailures = 0;
  private readonly MAX_CONSECUTIVE_EXECUTION_FAILURES = 3;

  // CCIP-2026-0511V: Server-side session termination observers.
  // The close_goal_session_trade RPC atomically terminates the parent session
  // when all execution channels empty. The browser live engine must observe
  // that state change to halt scanning + clear in-memory state.
  private sessionStatusChannel: RealtimeChannel | null = null;
  private sessionTerminationWatchdog: NodeJS.Timeout | null = null;
  private readonly TERMINATION_WATCHDOG_MS = 15000;
  private readonly TERMINAL_DB_STATUSES = new Set([
    'stopped', 'user_stopped', 'system_stopped',
    'goal_achieved', 'timeout', 'weekend_shutdown',
    'expired', 'completed'
  ]);

  private readonly POLLING_INTERVAL_MS = 60000; // 60s = 75% fewer LLM calls
  private readonly MAX_DAILY_LOSS_PERCENT = 10;

  private reasoningToString(reasoning: unknown): string {
    if (typeof reasoning === 'string') return reasoning;
    if (reasoning && typeof reasoning === 'object') {
      const r = reasoning as Record<string, unknown>;
      if (typeof r.thesis_why === 'string') return r.thesis_why;
      return JSON.stringify(reasoning);
    }
    return '';
  }

  /**
   * Start live trading engine for a goal session
   */
  async startSession(config: GoalSessionLiveConfig): Promise<{ success: boolean; message: string }> {
    try {
      if (this.activeSession) {
        return {
          success: false,
          message: 'Another session is already running. Stop it first.'
        };
      }

      logger.info(LogCategory.AI_TRADING, `Starting goal session: ${config.goalSessionId}`);

      const { data: goalSession, error } = await supabase
        .from('goal_sessions')
        .select('*')
        .eq('id', config.goalSessionId)
        .single();

      if (error || !goalSession) {
        return {
          success: false,
          message: 'Goal session not found'
        };
      }

      if (goalSession.status !== 'scanning' && goalSession.status !== 'initializing') {
        return {
          success: false,
          message: `Cannot start trading: session status is ${goalSession.status}`
        };
      }

      // ðŸŽ¯ GOAL INTELLIGENCE: Classify goal before session start
      logger.info(LogCategory.AI_TRADING, 'ðŸŽ¯ Classifying goal with Intelligence Layer...');

      // Get user balance from user_profiles table
      const { data: userData } = await supabase
        .from('user_profiles')
        .select('account_balance')
        .eq('id', config.userId)
        .maybeSingle();

      const currentBalance = userData?.account_balance || config.initialBalance;

      this.goalClassification = goalIntelligenceClassifier.classify({
        goalAmount: goalSession.target_value,
        accountBalance: currentBalance,
        timeframe: goalSession.timeframe
      });

      logger.info(
        LogCategory.AI_TRADING,
        `ðŸŽ¯ Goal Classification: ${this.goalClassification.mode.toUpperCase()} mode (${this.goalClassification.goalRatioPercent.toFixed(1)}% of balance)`
      );
      logger.info(LogCategory.AI_TRADING, `ðŸŽ¯ Psychology: ${this.goalClassification.executionPsychology}`);
      logger.info(LogCategory.AI_TRADING, `ðŸŽ¯ Expected trades: ${this.goalClassification.expectedTradeCount}`);

      // CCIP-2026-03-09: Growth mode block removed. Alpha executes for all goal sizes.
      // Update goal session with classification
      await supabase
        .from('goal_sessions')
        .update({
          goal_mode: this.goalClassification.mode,
          goal_ratio_percent: this.goalClassification.goalRatioPercent,
          execution_psychology: this.goalClassification.executionPsychology,
          goal_efficient_risk_pct: this.goalClassification.maxRiskPerTradePct
        })
        .eq('id', config.goalSessionId);

      // CCIP: Validate and normalize timeframe from config using centralized authority
      const validatedTimeframe = generateTimeframe(config.timeframe, 'M15');
      this.config = {
        ...config,
        timeframe: validatedTimeframe
      };
      this.activeSession = config.goalSessionId;
      this.sessionStartTime = new Date();
      this.openTrades = [];
      this.timeframeExpired = false;
      this.allowNewTrades = true;
      this.tradesOpenAtExpiration = 0;
      this.monitoringModeMessageSent = false;
      this.isStopping = false; // RACE CONDITION FIX: Reset stopping flag for new session
      this.scanCompleteNoTrade = false; // SSOT: Reset scan-halt flag for new session
      this.tradeExecutedInSession = false; // GOVERNANCE: Reset trade-executed flag for new session
      this.hasActiveEntryIntent = false; // ENTRY-MONITOR-GUARD: Reset for new session
      this.consecutiveStaleDataCycles = 0; // CCIP-2026-0510D: Reset stale-data retry counter for new session

      logger.setCategoryLevel(LogCategory.AI_TRADING, LogLevel.INFO);

      CCIPTradeExecutionTracker.initialize().catch(() => {});
      CCIPConfidenceGateAdjustment.initialize().catch(() => {});

      // âœ… CRITICAL: Initialize autonomous Pipnosis Alpha brain
      await eventBasedLLMEngine.initialize(config.userId, config.goalSessionId);
      eventBasedLLMEngine.setAutonomousBrain(true);
      logger.info(LogCategory.AI_TRADING, 'âœ… Autonomous Pipnosis Alpha Brain ACTIVATED');
      logger.info(LogCategory.AI_TRADING, 'âœ… Strategy planning + condition monitoring enabled');
      logger.info(LogCategory.AI_TRADING, 'âœ… Reward-driven learning system active');

      localSessionMemory.createSession(
        `live-${config.goalSessionId}`,
        config.userId,
        `Live Goal Session: ${config.symbol}`,
        {
          symbol: config.symbol,
          timeframe: config.timeframe,
          useLLM: config.useLLM,
          riskMode: config.riskMode,
          initialBalance: config.initialBalance
        }
      );

      const { goalSessionStateMachine } = await import('./coordinators/goal-session-state-machine');
      await goalSessionStateMachine.transition(config.goalSessionId, 'scanning', {
        reason: 'Session started - beginning market scan',
        triggeredBy: 'goal-session-live-engine',
      });
      await supabase
        .from('goal_sessions')
        .update({
          last_scan_time: new Date().toISOString(),
          execution_mode: 'client',
          client_last_seen: new Date().toISOString()
        })
        .eq('id', config.goalSessionId);

      // Entry monitoring is now handled by entry-intent-monitor-mode directly

      this.startPolling();
      this.startSessionTerminationObservers(config.goalSessionId);

      // Insert session started notification for push
      await supabase.from('goal_notifications').insert({
        goal_session_id: config.goalSessionId,
        user_id: config.userId,
        type: 'session_started',
        priority: 'medium',
        title: 'ðŸš€ Smart Goal Session Started',
        message: `Scanning ${config.watchlist?.join(', ') || config.symbol} for ${config.riskMode} risk opportunities. Target: $${config.initialBalance}`,
        metadata: {
          watchlist: config.watchlist,
          symbol: config.symbol,
          timeframe: config.timeframe,
          risk_mode: config.riskMode,
          target: config.initialBalance
        },
        channels: ['in_app']
      });

      logger.info(LogCategory.AI_TRADING, 'âœ… Session started - LIVE DEMO MODE with real price monitoring');
      logger.debug(LogCategory.AI_TRADING, 'âœ… SL/TP will be visible on charts');
      logger.debug(LogCategory.AI_TRADING, 'âœ… Polling every 15 seconds for triggers');

      return {
        success: true,
        message: 'Autonomous trading session started - Personality-driven AI active'
      };
    } catch (error) {
      console.error('[Goal Live Engine] Error starting session:', error);
      return {
        success: false,
        message: `Failed to start session: ${(error as Error).message}`
      };
    }
  }

  /**
   * Stop live trading engine
   */
  async stopSession(): Promise<{ success: boolean; message: string }> {
    try {
      // SSOT: CRITICAL null safety check
      // Prevents id=eq.null queries if activeSession was already cleared
      if (!this.activeSession) {
        logger.info(LogCategory.AI_TRADING, 'No active session to stop (already cleared)');
        return {
          success: false,
          message: 'No active session to stop'
        };
      }

      // Capture session ID before any async operation
      const sessionId = this.activeSession;
      const userId = this.config?.userId;

      // RACE CONDITION FIX: Set stopping flag BEFORE stopping polling
      // This prevents new operations from starting while cleanup is in progress
      this.isStopping = true;
      this.hasActiveEntryIntent = false; // ENTRY-MONITOR-GUARD: Clear on session stop

      logger.info(LogCategory.AI_TRADING, `Stopping goal session: ${sessionId}`);

      this.stopPolling();
      this.stopSessionTerminationObservers();

      if (this.openTrades.length > 0) {
        logger.info(LogCategory.AI_TRADING, `Closing ${this.openTrades.length} open trades...`);
        await this.closeAllPositions('session_stopped');
      }

      const summary = localSessionMemory.generateSessionSummary(`live-${sessionId}`);
      if (summary) {
        await this.saveLiveSessionSummary(summary);
      }

      // SSOT COMPLIANCE: Fetch session data SAFELY with null check
      // Use maybeSingle() to handle not found gracefully
      const { data: sessionData, error: sessionError } = await supabase
        .from('goal_sessions')
        .select('created_at, target_value, current_progress')
        .eq('id', sessionId)
        .maybeSingle();

      if (sessionError) {
        logger.error(LogCategory.AI_TRADING, `Failed to fetch session data: ${sessionError.message}`);
      }

      const { data: tradesData = [] } = await supabase
        .from('goal_session_trades')
        .select('id')
        .eq('goal_session_id', sessionId)
        .in('status', ['open', 'closed']);

      const durationMinutes = sessionData?.created_at
        ? (Date.now() - new Date(sessionData.created_at).getTime()) / (1000 * 60)
        : 0;

      // Insert session ended notification for push (non-critical, wrapped in try-catch)
      if (this.config && sessionData) {
        try {
          await supabase.from('goal_notifications').insert({
            goal_session_id: sessionId,
            user_id: this.config.userId,
            type: 'session_ended',
            priority: 'medium',
            title: 'âœ‹ Session Closed',
            message: `Your session ended after ${Math.round(durationMinutes)} minutes. ${tradesData?.length || 0} trade${tradesData?.length !== 1 ? 's' : ''} completed. Final: $${(sessionData?.current_progress || 0).toFixed(2)}`,
            metadata: {
              close_reason: 'user_stopped',
              duration_minutes: durationMinutes,
              trades_in_session: tradesData?.length || 0,
              current_progress: sessionData?.current_progress || 0,
              target_value: sessionData?.target_value || 0
            },
            channels: ['in_app']
          });
        } catch (notifError) {
          logger.warn(LogCategory.AI_TRADING, `Failed to insert session_ended notification: ${notifError}`);
          // Continue - notification failure doesn't block session close
        }
      }

      // Note: Database update of goal_sessions is handled by atomic_close_goal_session() RPC
      // in SmartGoalSessionManager.stopSession(). This function is FALLBACK cleanup only.

      // Entry intent cleanup is now handled automatically by entry-intent-monitor-mode

      localSessionMemory.closeSession(`live-${sessionId}`);

      // CRITICAL: Clear state AFTER all operations using sessionId
      this.activeSession = null;
      this.config = null;
      this.openTrades = [];
      this.sessionStartTime = null;
      this.isStopping = false;

      logger.info(LogCategory.AI_TRADING, 'Live trading session stopped successfully');

      return {
        success: true,
        message: 'Live trading session stopped'
      };
    } catch (error) {
      logger.error(LogCategory.AI_TRADING, `Error stopping session: ${error}`);
      this.isStopping = false;
      return {
        success: false,
        message: `Failed to stop session: ${(error as Error).message}`
      };
    }
  }

  /**
   * Start candle polling
   */
  private startPolling(): void {
    this.pollingInterval = setInterval(async () => {
      await this.processCandleUpdate();
    }, this.POLLING_INTERVAL_MS);

    this.processCandleUpdate();
  }

  /**
   * Stop candle polling
   */
  private stopPolling(): void {
    if (this.pollingInterval) {
      clearInterval(this.pollingInterval);
      this.pollingInterval = null;
    }
  }

  /**
   * CCIP-2026-0511V: Observe server-side session termination.
   *
   * The close_goal_session_trade RPC (CCIP-2026-0511S) atomically flips the
   * parent session to 'system_stopped' / 'user_stopped' / 'goal_achieved' the
   * moment the last trade closes and all execution channels are empty. Without
   * this observer, the in-browser live engine keeps scanning even though the
   * session is dead at the DB layer â€” producing the "stuck on Scanning" UI.
   *
   * Two-channel defense:
   *   1. Postgres Realtime UPDATE on goal_sessions filtered by this session id
   *   2. 15s watchdog poll â€” catches any realtime drop/throttle
   */
  private startSessionTerminationObservers(sessionId: string): void {
    this.stopSessionTerminationObservers();

    try {
      this.sessionStatusChannel = supabase
        .channel(`live-engine-session-${sessionId}`)
        .on(
          'postgres_changes',
          {
            event: 'UPDATE',
            schema: 'public',
            table: 'goal_sessions',
            filter: `id=eq.${sessionId}`,
          },
          (payload) => {
            const newStatus = (payload.new as { status?: string } | null)?.status;
            if (newStatus && this.TERMINAL_DB_STATUSES.has(newStatus)) {
              this.handleServerSideTermination(sessionId, newStatus, 'realtime');
            }
          }
        )
        .subscribe();
    } catch (err) {
      logger.warn(LogCategory.AI_TRADING, `[CCIP-2026-0511V] Realtime subscribe failed: ${err}`);
    }

    this.sessionTerminationWatchdog = setInterval(async () => {
      if (!this.activeSession || this.activeSession !== sessionId || this.isStopping) return;
      try {
        const { data } = await supabase
          .from('goal_sessions')
          .select('status')
          .eq('id', sessionId)
          .maybeSingle();
        const status = data?.status;
        if (status && this.TERMINAL_DB_STATUSES.has(status)) {
          this.handleServerSideTermination(sessionId, status, 'watchdog');
        }
      } catch {
        // Silent â€” watchdog retries next tick.
      }
    }, this.TERMINATION_WATCHDOG_MS);
  }

  private stopSessionTerminationObservers(): void {
    if (this.sessionStatusChannel) {
      try {
        supabase.removeChannel(this.sessionStatusChannel);
      } catch {
        // Ignore cleanup errors.
      }
      this.sessionStatusChannel = null;
    }
    if (this.sessionTerminationWatchdog) {
      clearInterval(this.sessionTerminationWatchdog);
      this.sessionTerminationWatchdog = null;
    }
  }

  private handleServerSideTermination(
    sessionId: string,
    dbStatus: string,
    source: 'realtime' | 'watchdog'
  ): void {
    if (!this.activeSession || this.activeSession !== sessionId) return;
    if (this.isStopping) return;

    logger.info(
      LogCategory.AI_TRADING,
      `[CCIP-2026-0511V] Session ${sessionId.substring(0, 8)} terminated server-side (${dbStatus}, via ${source}). Halting live engine.`
    );

    // Immediately stop polling + observers so no further scans fire while
    // the async stopSession() cleanup runs.
    this.stopPolling();
    this.stopSessionTerminationObservers();

    void this.stopSession().catch((err) => {
      logger.warn(LogCategory.AI_TRADING, `[CCIP-2026-0511V] stopSession() after server termination failed: ${err}`);
    });
  }

  /**
   * Process candle update with mutex to prevent race conditions
   */
  private async processCandleUpdate(): Promise<void> {
    if (this.isStopping || !this.config || !this.activeSession) {
      return;
    }

    if (this.scanCompleteNoTrade) {
      logger.debug(LogCategory.AI_TRADING, 'Scan already completed with no trades - polling halted');
      return;
    }

    // CCIP-FIX (2026-03-02 MULTI-TRADE-GOVERNANCE-SSOT):
    // tradeExecutedInSession must NOT permanently block scanning when the session
    // authorises more than one concurrent trade (max_concurrent_trades > 1 or
    // multi_trade_enabled = true).  The DB-backed guard at processMultiSymbolCycle
    // (db trade count >= maxConcurrentTrades) is the SSOT for concurrency limits and
    // is always evaluated regardless.  This flag is only a hard gate in single-trade
    // mode where maxConcurrentTrades === 1.
    if (this.tradeExecutedInSession && this.config.maxConcurrentTrades <= 1) {
      logger.info(LogCategory.AI_TRADING, 'GOVERNANCE: Single-trade mode - trade already executed, scanning permanently halted. Start new session to scan again.');
      return;
    }

    // ENTRY-MONITOR-GUARD: If an entry intent is currently active (waiting for zone),
    // skip the full scan cycle entirely. Re-scanning would ask Alpha again, get a
    // NO_TRADE response (because we're still waiting for the pullback), and that would
    // fire emitNoTradeEvent which kills the session. The autonomous-entry-monitor handles
    // execution once price enters the zone â€” no scan needed here.
    // On each polling tick, re-check the DB to see if the intent resolved so scanning
    // can resume automatically if the monitor cancels or expires the intent.
    if (this.hasActiveEntryIntent) {
      if (this.activeSession) {
        const { data: pendingIntents } = await supabase
          .from('entry_intents')
          .select('id, status')
          .eq('session_id', this.activeSession)
          .eq('status', 'monitoring')
          .limit(1);
        if (!pendingIntents || pendingIntents.length === 0) {
          logger.info(LogCategory.AI_TRADING, '[Entry Monitor] Monitoring intent resolved (executed/expired/cancelled) â€” clearing guard, scanning may resume');
          this.hasActiveEntryIntent = false;
          // Fall through to normal scan cycle below
        } else {
          logger.debug(LogCategory.AI_TRADING, '[Entry Monitor] Active entry intent still monitoring â€” skipping scan cycle, waiting for zone entry');
          return;
        }
      } else {
        return;
      }
    }

    if (this.processingLock) {
      logger.debug(LogCategory.AI_TRADING, 'Polling already in progress, skipping...');
      return;
    }

    this.processingLock = true;

    try {
      // SSOT: Database triggers handle continuation timeout enforcement
      // Client processes candles autonomously - no continuation modal needed at client level
      // Timeout enforcement is database-driven for consistency across all clients

      await this.processCandleAutonomous();
    } catch (error) {
      console.error('[Goal Live Engine] Error processing candle update:', error);
      logger.error(LogCategory.AI_TRADING, 'Candle processing error', { error });
    } finally {
      this.processingLock = false;
    }
  }

  /**
   * Process multi-symbol trading cycle
   * Evaluates all watchlist symbols and selects the best opportunity
   */
  private async processMultiSymbolCycle(watchlist: string[]): Promise<void> {
    let tradeExecuted = false;
    // âœ… SSOT FIX: Declare at function scope so catch block can access for diagnostics
    let tradeableSnapshots: any[] | undefined;
    // âœ… SSOT FIX: Declare at function scope for error handler access
    let activeSession: string | null = null;

    try {
      // ðŸ” RACE CONDITION FIX: Early exit if session is stopping or config is null
      if (this.isStopping || !this.config || !this.activeSession) {
        return;
      }

      // ðŸ”’ CRITICAL: Create local copy of config to prevent race condition
      // this.config can be set to null by stop() while async operations are running
      // Using a local copy ensures we have stable references throughout execution
      const config = this.config;
      activeSession = this.activeSession;

      // CCIP-2026-0511G: User-rescan governance. When an intent is abandoned
      // (SL cross or 24h safety ceiling), the session is parked in
      // 'awaiting_user_rescan'. Polling must halt until the user taps
      // "Scan Again" â€” no automatic scans, no next_scan_time writes.
      {
        const { data: sessionRow } = await supabase
          .from('goal_sessions')
          .select('status')
          .eq('id', activeSession)
          .maybeSingle();

        if (sessionRow?.status === 'awaiting_user_rescan') {
          logger.info(
            LogCategory.AI_TRADING,
            `[CCIP-2026-0511G] Session ${activeSession} is awaiting user rescan â€” skipping scan cycle.`
          );
          return;
        }
      }

      // ðŸ” CRITICAL: Log entry to processMultiSymbolCycle for debugging

      // ðŸ’­ THOUGHT STREAM: Clear old thoughts
      try {
        await alphaThoughtStream.clearScanThoughts(activeSession);
      } catch (error) {
        logger.error(LogCategory.AI_TRADING, '[AlphaThoughts] Failed to clear old thoughts', { error });
      }

      // ðŸ§¹ SCAN RESET: Clear in-memory thesis cache for this session before each scan
      // Prevents expired thesis fingerprints from prior scans contaminating current scan
      // DB-backed entry_thesis_memory records have TTLs and self-expire; this clears the memory layer only
      if (activeSession) {
        entryThesisMemoryService.clearSessionCache(activeSession);
      }

      // âœ… ENTRY MONITOR: Block global rescans during ENTRY_MONITOR mode
      // Monitor state NO LONGER blocks Alpha from scanning - Alpha decides
      if (activeSession) {

        if (false) {  // This condition is always false - monitor state doesn't block scanning
          // This should never happen now, but log if it does
          logger.warn(
            LogCategory.AI_TRADING,
            `[ENTRY_MONITOR] scanCheck returned false (unexpected) - ${scanCheck.reason}`
          );
        }

        // ðŸ”¥ SSOT FIX: Active intents are visual/advisory only - NEVER block Alpha from scanning
        // Alpha decides: execute now OR keep scanning. Entry Monitor does not control this.
      } else {
      }

      // ðŸ” AGGRESSIVE LOGGING: Entry point
      if (import.meta.env.DEV) {
      }

      // Fetch async market status once to check DB holidays (synchronous
      // isSymbolMarketOpen only checks weekends, not database-backed holidays like Good Friday).
      const dbMarketStatus = await marketScheduleService.getMarketStatus();
      const dbHoliday = await marketScheduleService.isHoliday();
      const isForexClosedByHoliday = dbMarketStatus.status === 'holiday' || dbMarketStatus.status === 'early_close';

      // Determine which symbols are truly tradeable:
      // - Forex/Indices require both the synchronous weekend check AND no DB holiday
      const openMarketSymbols = watchlist.filter(symbol => {
        if (isForexClosedByHoliday) return false;
        return isSymbolMarketOpen(symbol);
      });
      const closedSymbols = watchlist.filter(symbol => !openMarketSymbols.includes(symbol));

      if (openMarketSymbols.length === 0) {
        logger.info(LogCategory.AI_TRADING, 'ðŸ›‘ All markets closed - skipping scan to preserve LLM credits');
        await this.sendAIMessage('Markets closed - Scanning paused until reopen');
        return;
      }

      if (openMarketSymbols.length < watchlist.length) {
        let marketMessage = '';
        if (closedSymbols.length > 0) {
          marketMessage = `ðŸ“Š Scanning ${openMarketSymbols.length} open markets. ${closedSymbols.length} symbols temporarily unavailable (${closedSymbols.join(', ')}).`;
        }

        if (marketMessage) {
          await this.sendAIMessage(marketMessage);
        }
      }

      // Check weekend protection - find first tradeable symbol to confirm trading is allowed.
      // openMarketSymbols is already holiday-aware so this is mainly a safeguard.
      let canTrade: { allowed: boolean; reason?: string; holidayName?: string } = { allowed: false, reason: 'No tradeable symbols found' };
      for (const sym of openMarketSymbols) {
        const result = await weekendProtectionService.canOpenNewTrade(sym);
        if (result.allowed) {
          canTrade = result;
          break;
        }
        canTrade = result;
      }

      if (!canTrade.allowed) {
        logger.info(LogCategory.AI_TRADING, `ðŸ›‘ Trading disabled: ${canTrade.reason}`);
        await this.sendAIMessage(`â¸ï¸ ${canTrade.reason}`);
        return;
      }

      // CRITICAL: Verify with DB before expensive operations (prevents memory desync bugs)
      const { count: dbCount, error: countError } = await supabase
        .from('goal_session_trades')
        .select('*', { count: 'exact', head: true })
        .eq('goal_session_id', activeSession!)
        .eq('status', 'open');

      if (countError) {
        logger.error(LogCategory.AI_TRADING, 'Error querying trade count:', countError);
      }

      const tradeCount = dbCount || 0;

      // Use DB as source of truth
      if (tradeCount >= config.maxConcurrentTrades) {
        logger.debug(LogCategory.AI_TRADING, `â¸ï¸ Max trades (${config.maxConcurrentTrades}) reached - skipping expensive scan`);
        return;
      }

      logger.debug(LogCategory.AI_TRADING, `ðŸ“Š Building snapshots for ${openMarketSymbols.length} symbols with open markets...`);

      const snapshotStartTime = Date.now();

      // SSOT PRICE FRESHNESS: Invoke autonomous price poller to ensure realtime_prices table is fresh
      // Server polling keeps data fresh independently of client polling cycle
      // This ensures execution freshness gate (30s) is always satisfied
      // CCIP-TIMEOUT-FIX-2026-03-12: Hard 4s timeout prevents poller cold-start from blocking
      // the entire scan cycle. The poller is advisory â€” if it cannot respond in 4s, we continue
      // with whatever prices are already in realtime_prices. The freshness gate downstream
      // will reject stale prices independently. This timeout is owned here; do not increase it.
      try {
        const pollerUrl = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/autonomous-price-poller`;
        const pollerAbortController = new AbortController();
        const pollerTimeoutId = setTimeout(() => pollerAbortController.abort(), 4000);

        try {
          const pollerResponse = await fetch(pollerUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${import.meta.env.VITE_SUPABASE_ANON_KEY}`
            },
            body: JSON.stringify({ symbols: openMarketSymbols }),
            signal: pollerAbortController.signal
          });

          clearTimeout(pollerTimeoutId);

          if (!pollerResponse.ok) {
            logger.warn(LogCategory.AI_TRADING, '[Price Poller] Polling failed', {
              status: pollerResponse.status
            });
          } else {
            const pollerResult = await pollerResponse.json();
            logger.debug(LogCategory.AI_TRADING, '[Price Poller] âœ… Price freshness updated', {
              polledCount: pollerResult.polledCount
            });
          }
        } catch (fetchError: any) {
          clearTimeout(pollerTimeoutId);
          if (fetchError?.name === 'AbortError') {
            logger.warn(LogCategory.AI_TRADING, '[Price Poller] Timed out after 4s â€” continuing with cached prices');
          } else {
            throw fetchError;
          }
        }
      } catch (pollerError) {
        logger.warn(LogCategory.AI_TRADING, '[Price Poller] Failed to invoke', { error: pollerError });
        // Non-fatal: Continue with snapshot building
      }

      // CCIP-STYLE-TF-2026: Pass tradeStyle as the SSOT for timeframe selection.
      // riskMode controls financial exposure only â€” snapshot builder derives timeframe from style.
      const snapshotResult = await multiSymbolSnapshotBuilder.buildSnapshots(openMarketSymbols, config?.tradeStyle);

      if (snapshotResult.snapshots.length === 0) {
        logger.debug(LogCategory.AI_TRADING, 'âš ï¸ No symbol data available');
        return;
      }

      logger.debug(LogCategory.AI_TRADING, `âœ… ${snapshotResult.tradeableSymbols.length}/${snapshotResult.snapshots.length} symbols tradeable`);

      if (snapshotResult.blockedSymbols.size > 0) {
        snapshotResult.blockedSymbols.forEach((reason, symbol) => {
          logger.debug(LogCategory.AI_TRADING, `âŒ ${symbol}: Blocked (${reason})`);
        });
      }

      // âœ… SSOT FIX: Assign to function-scoped variable (no const redeclaration)
      tradeableSnapshots = snapshotResult.snapshots.filter(s => s.tradeable);

      // ðŸ’­ THOUGHT STREAM: Emit filtering results
      try {
        const qualitySymbols = tradeableSnapshots.map(s => s.symbol);
        await alphaThoughtStream.emitFiltering(
          activeSession,
          config.userId,
          tradeableSnapshots.length,
          snapshotResult.snapshots.length,
          qualitySymbols
        );
      } catch (error) {
        logger.error(LogCategory.AI_TRADING, '[AlphaThoughts] Failed to emit filtering', { error });
      }

      if (tradeableSnapshots.length === 0) {
        logger.debug(LogCategory.AI_TRADING, 'ðŸš« No tradeable opportunities - WAIT mode');

        const marketCount = openMarketSymbols.length;
        const blockedSymbols = Array.from(snapshotResult.blockedSymbols.entries());
        const blockedCount = blockedSymbols.length;
        const passedCount = snapshotResult.snapshots.length;

        let contextMsg = `Scanned ${marketCount} open markets â€” all ${blockedCount > 0 ? blockedCount + ' blocked before analysis' : 'pairs screened'}.`;

        if (blockedCount > 0) {
          const topBlockReason = blockedSymbols.slice(0, 2).map(([sym, reason]) => `${sym} (${reason})`).join(', ');
          contextMsg += ` Blocked: ${topBlockReason}.`;
        }

        if (passedCount === 0) {
          contextMsg += ` No symbols had sufficient price data. System will retry next cycle.`;
        } else {
          const avgAtr = snapshotResult.snapshots.reduce((sum, s) => {
            const atrVal = typeof s.atr === 'number' ? s.atr : (s.atr as any)?.value ?? 0;
            return sum + atrVal;
          }, 0) / passedCount;
          const currentHour = new Date().getUTCHours();
          const isAsianSession = currentHour >= 0 && currentHour < 8;
          const isLondonOpen = currentHour >= 7 && currentHour < 9;
          const isNYOpen = currentHour >= 13 && currentHour < 15;

          if (isAsianSession) {
            contextMsg += ` Asian session typically has lower volatility â€” setups emerge during London open (08:00 UTC).`;
          } else if (avgAtr < 0.0005) {
            contextMsg += ` ATR is low across all pairs â€” market is consolidating. High-probability setups require expanded ranges.`;
          } else if (isLondonOpen || isNYOpen) {
            contextMsg += ` Session open detected â€” volatility should expand shortly.`;
          } else {
            contextMsg += ` Monitoring for structural setups. Will scan again next cycle.`;
          }
        }

        await this.sendAIMessage(contextMsg);
        return;
      }

      if (import.meta.env.DEV) {
      }

      const marketStates: FullMarketState[] = tradeableSnapshots.map(snapshot => ({
        symbol: snapshot.symbol,
        price: snapshot.price,
        livePrice: snapshot.livePrice,
        ema20: snapshot.ema20,
        ema50: snapshot.ema50,
        ema200: snapshot.ema200,
        rsi: snapshot.rsi,
        stochRsi: snapshot.stochRsi,
        atr: safeExtractATRValue(snapshot.atr, `FullMarketState.${snapshot.symbol}`),
        vwap: snapshot.vwap,
        trend: snapshot.trend,
        volatility: snapshot.volatility,
        momentum: snapshot.momentum,
        support: snapshot.support,
        resistance: snapshot.resistance,
        swingHigh: snapshot.swingHigh,
        swingLow: snapshot.swingLow,
        recentCandles: snapshot.recentCandles,
        structure: snapshot.structure,
        omegaSensors: snapshot.omegaSensors,
        regime: snapshot.regime,
        adversarial: snapshot.adversarial
      }));

      // CCIP-ALPHA-HUNTER-LAW: riskTolerance is ALWAYS 0.8 (hunter posture).
      // Alpha is a permanent hunter on every style, every session, every market phase.
      // The user's dollar risk amount controls POSITION SIZING only â€” it NEVER affects
      // Alpha's hunting aggressiveness. Coupling riskMode to riskTolerance was architecturally
      // fatal: a user risking $100 on a $10k account deserves the same aggressive Alpha as
      // a user risking $300. Dollar risk = capital protection. riskTolerance = Alpha's mandate.
      const traderScore: TraderScore = {
        currentLevel: 1,
        totalTrades: 0,
        winRate: 0,
        profitFactor: 1.0,
        avgHoldTime: 0,
        riskTolerance: 0.8,
        preferredTimeframe: config.timeframe,
        learningProgress: 0
      };

      // ðŸŽ¯ BUILD GOAL CONTEXT for Alpha's awareness
      const { data: sessionData } = await supabase
        .from('goal_sessions')
        .select('target_value, starting_balance')
        .eq('id', activeSession)
        .single();

      const { data: closedTrades } = await supabase
        .from('goal_session_trades')
        .select('profit_loss')
        .eq('goal_session_id', activeSession)
        .eq('status', 'closed');

      const currentProgress = closedTrades?.reduce((sum, t) => sum + (t.profit_loss || 0), 0) || 0;
      // CCIP-2026-0528C: target_value is a sentinel (risk_budget * 10) â€” not a real profit target.
      // The meaningful number for Alpha is the per-trade risk budget (config.dollarRisk / maxConcurrentTrades).
      const isMultiTrade = config.multiTradeMode ?? (config.maxConcurrentTrades > 1);
      const riskPerTrade = config.dollarRisk
        ? (isMultiTrade ? config.dollarRisk / config.maxConcurrentTrades : config.dollarRisk)
        : (config.initialBalance * getRiskPercentage(config.riskMode) / 100);
      const targetGoal = riskPerTrade; // Alpha's context: how much is risked per trade
      const remainingGoal = targetGoal; // Each trade is independent â€” always the full per-trade risk
      const goalPercentage = (riskPerTrade / config.initialBalance) * 100;

      // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
      // CCIP COMPLIANT: Market-Aware Goal Feasibility Estimation (SSOT)
      // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
      //
      // âœ… GOAL FEASIBILITY ESTIMATION ONLY - NOT REAL TRADE PRICES
      // âš ï¸ CRITICAL: These reference prices are for estimation ONLY
      // They should NEVER be used in actual trade execution
      // Real trades use actual market prices from snapshot data
      //
      // Purpose: Estimate "how many pips needed" to reach goal
      // Method: Use market-aware reference symbol (SSOT: getEstimationReferenceSymbol)
      //   - Forex OPEN â†’ EURUSD (most liquid, best reference)
      //
      // This provides context for Alpha's decision-making, but Alpha ALWAYS
      // uses real market prices, real symbol data, and real opportunity analysis

      const riskPercent = getRiskPercentage(config.riskMode);
      const estimationRef = getEstimationReferenceSymbol();

      const ESTIMATION_REFERENCE_ENTRY = estimationRef.referenceEntry;
      const refPipInfo = getCurrencyPipInfo(estimationRef.symbol);
      const ESTIMATION_REFERENCE_STOP = ESTIMATION_REFERENCE_ENTRY - (estimationRef.referenceStopPips * refPipInfo.pipValue);

      if (import.meta.env.DEV) {
      }

      // âœ… PHASE 3.1 SECTION 3: Use EstimationRiskCalculator (SSOT for estimations)
      // Fast, synchronous estimation for goal amount calculations
      const { estimationRiskCalculator } = await import('./estimation-risk-calculator');
      const estimate = estimationRiskCalculator.estimatePositionSize({
        balance: config.initialBalance,
        riskPercent,
        symbol: estimationRef.symbol,  // Market-aware reference symbol
        entryPrice: ESTIMATION_REFERENCE_ENTRY,  // NOT REAL PRICE - estimation only
        stopLossPrice: ESTIMATION_REFERENCE_STOP,  // NOT REAL PRICE - estimation only
        isEstimation: true  // Suppress misleading logs
      });
      const estimatedLotSize = estimate.lotSize;

      // Calculate dollar per pip for this lot size
      const estimatedDollarPerPip = calculateDollarPerPip(estimationRef.symbol, estimatedLotSize);
      const pipsNeededEstimate = Math.abs(remainingGoal / estimatedDollarPerPip);

      const goalContext: import('../brains/coordinator-alpha').GoalContext = {
        hasGoal: true,
        currentBalance: config.initialBalance,
        targetGoal,
        currentProgress,
        remainingGoal,
        goalPercentage,
        pipsNeededEstimate,
        riskMode: config.riskMode,
        riskPercent: getRiskPercentage(config.riskMode),
        sessionId: this.activeSession ?? undefined,
        tradeStyle: config.tradeStyle,
        // CCIP-MULTI-TRADE-TOP-N: propagate multi-trade intent to orchestrator so
        // the early-exit optimisation is suppressed and all symbols are evaluated.
        multiTradeMode: config.multiTradeMode ?? (config.maxConcurrentTrades > 1),
      };

      if (import.meta.env.DEV) {
      }

      logger.debug(LogCategory.AI_TRADING, `ðŸ§  Running Omega Council for ${marketStates.length} symbols...`);
      if (import.meta.env.DEV) {
      }
      const orchestratorStartTime = Date.now();

      // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
      // IM SIGNAL MAP: Query session_intelligence_data for pre-computed
      // per-symbol signals. Keyed by symbol for O(1) lookup in orchestrator.
      // Non-blocking: empty map on failure, scan continues normally.
      // specificSymbols filter applied here if present.
      // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
      const imSignalMap = new Map<string, Record<string, unknown>>();
      try {
        const { data: intelligenceRow } = await supabase
          .from('session_intelligence_data')
          .select('all_pair_scores, top_pairs, heating_pairs')
          .gt('expires_at', new Date().toISOString())
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();

        if (intelligenceRow?.all_pair_scores && Array.isArray(intelligenceRow.all_pair_scores)) {
          const activeSymbols = config.specificSymbols && config.specificSymbols.length > 0
            ? new Set(config.specificSymbols)
            : null;

          for (const entry of intelligenceRow.all_pair_scores as Record<string, unknown>[]) {
            const sym = entry.symbol as string | undefined;
            if (!sym) continue;
            if (activeSymbols && !activeSymbols.has(sym)) continue;
            imSignalMap.set(sym, entry);
          }

          if (import.meta.env.DEV) {
          }
        }
      } catch (imErr) {
        console.warn('[IM Signal] Failed to load session_intelligence_data â€” proceeding without IM signals:', imErr);
      }

      // CCIP GOVERNANCE: If user launched this session via "Analyze with Alpha" card button,
      // inject the card signal directly into imSignalMap for the selected symbol.
      // This overrides/enriches the DB entry so Alpha receives the exact pre-computed
      // intelligence (direction, scalpSubMode, scalpPattern, momentumPhase) the user saw.
      if (config.cardSignal && typeof config.cardSignal === 'object') {
        const cardSymbol = config.cardSignal.symbol as string | undefined;
        if (cardSymbol) {
          const existing = imSignalMap.get(cardSymbol) || {};
          imSignalMap.set(cardSymbol, { ...existing, ...config.cardSignal });
          if (import.meta.env.DEV) {
          }
        }
      }

      // Run Full Omega Council (Alpha Scout system removed for simplicity)
      const councilPromise = alphaOmegaOrchestrator.evaluateMultipleSymbols(
        marketStates,
        traderScore,
        config.userId,
        goalContext,
        imSignalMap
      );

      // CCIP-2026-03-11: Council timeout now sourced from SSOT (concurrent-execution-config.ts).
      // Previous hardcoded 180s violated SSOT and was too short: worst case is 3 batches Ã—
      // overlap session timeout (120s) = 360s. getCouncilTimeoutMs() returns 420s (360s + buffer).
      // Do NOT re-hardcode this value â€” change it in concurrent-execution-config.ts only.
      const councilTimeoutMs = getCouncilTimeoutMs();
      const timeoutPromise = new Promise<any>((_, reject) => {
        setTimeout(() => reject(new Error(`Council timeout after ${councilTimeoutMs / 1000}s`)), councilTimeoutMs);
      });

      let omegaDecisions: Map<string, any>;
      try {
        omegaDecisions = await Promise.race([councilPromise, timeoutPromise]);
      } catch (error) {
        // If timeout occurs, log detailed diagnostic info
        logger.error(LogCategory.AI_TRADING, 'Omega Council evaluation timed out', {
          symbolCount: marketStates.length,
          elapsed: Date.now() - orchestratorStartTime,
          error: error instanceof Error ? error.message : 'Unknown error'
        });

        // Send user notification about timeout
        const timeoutMinutes = Math.round(getCouncilTimeoutMs() / 60000);
        await this.sendAIMessage(
          `Market analysis timed out after ${timeoutMinutes} minutes while evaluating ${marketStates.length} symbols. ` +
          `This may indicate LLM rate limiting or network issues. Skipping this scan cycle.`
        );

        return; // Skip this scanning cycle
      }

      const orchestratorDuration = Date.now() - orchestratorStartTime;
      if (import.meta.env.DEV) {
      }

      // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
      // MANDATORY DECISION LOGGING (SSOT + CCIP REQUIREMENT)
      // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
      // ALL decisions must be logged to alpha_decisions table IMMEDIATELY
      // If logging fails, the scan must STOP (not continue silently)
      // This is critical for forensic analysis and Alpha learning

      try {
        for (const [symbol, decision] of omegaDecisions.entries()) {
          // Log every decision (BUY, SELL, WAIT, NO_TRADE)
          const marketState = marketStates.find(ms => ms.symbol === symbol);
          if (!marketState) {
            continue;
          }

          const actualOmegaVotes = decision.omega_votes || {};
          const voteEntries = Object.values(actualOmegaVotes).filter(Boolean);
          const buyVotes = voteEntries.filter((v: any) => v?.vote === 'BUY' || v?.direction === 'BUY' || v?.bias === 'BUY').length;
          const sellVotes = voteEntries.filter((v: any) => v?.vote === 'SELL' || v?.direction === 'SELL' || v?.bias === 'SELL').length;
          const majorityDirection = buyVotes > sellVotes ? 'BUY' : sellVotes > buyVotes ? 'SELL' : 'MIXED';
          const agreementCount = Math.max(buyVotes, sellVotes);

          // âœ… CCIP 2026-02-14: Extract real conflict data from decision
          // SSOT: Orchestrator is the authority for conflict detection
          const conflictInfo = decision.conflictInfo || {
            detected: false,
            type: 'NONE' as const
          };

          if (conflictInfo.detected) {
          }

          const decisionId = await alphaLearningTracker.logDecision(
            config.userId,
            decision,
            actualOmegaVotes as any,
            {
              direction: (majorityDirection as 'BUY' | 'SELL' | 'MIXED'),
              confidence: decision.confidence || 0,
              agreement_count: agreementCount,
              total_votes: voteEntries.length,
            },
            conflictInfo, // âœ… Real conflict data from orchestrator (not hardcoded)
            {
              symbol,
              timeframe: config.timeframe,
              currentPrice: marketState.currentPrice,
              atr: marketState?.atr ?? 0,
              session: marketState.regime?.session || 'unknown',
            },
            traderScore,
            config.goalSessionId
          );

          if (decisionId) {
          } else {
          }
        }

      } catch (loggingError) {
        // CRITICAL: If logging fails, stop the scan cycle
        console.error(`\nâ”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”`);
        console.error(`[MANDATORY LOGGING] âŒ CRITICAL: Decision logging failed`);
        console.error(`â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”â”`);
        console.error(loggingError);

        logger.error(LogCategory.AI_TRADING, 'âŒ CRITICAL: Mandatory decision logging failed', {
          error: loggingError instanceof Error ? loggingError.message : 'Unknown error',
          symbolCount: omegaDecisions.size,
        });

        await this.sendAIMessage(
          `ðŸš¨ CRITICAL ERROR: Failed to log trading decisions to database.\n\n` +
          `This is a mandatory requirement for system integrity and Alpha learning.\n` +
          `Scan cycle stopped to prevent data loss.\n\n` +
          `Error: ${loggingError instanceof Error ? loggingError.message : 'Unknown error'}`
        );

        // STOP SCANNING - do not continue without decision logging
        return;
      }

      // ðŸ”’ THESIS FILTER: Remove symbols with expired theses (Infinite Loop Fix)
      // This prevents rescanning the same symbol after it was abandoned due to runaway price
      logger.info(LogCategory.AI_TRADING, `[THESIS_FILTER] Checking ${tradeableSnapshots.length} symbols for expired theses...`);

      const filteredSnapshots: typeof tradeableSnapshots = [];
      const filteredDecisions = new Map<string, any>();
      let expiredThesisCount = 0;

      for (const snapshot of tradeableSnapshots) {
        const decision = omegaDecisions.get(snapshot.symbol);
        if (!decision) {
          continue;
        }

        // Only filter if decision is actionable (BUY/SELL/WAIT)
        if (['BUY', 'SELL', 'WAIT'].includes(decision.action)) {
          const direction: 'BUY' | 'SELL' = decision.action === 'SELL' ? 'SELL' : 'BUY';
          const entryZoneCenter = decision.entry || snapshot.price;

          // Check if thesis is expired for this symbol/direction combination
          const thesisCheck = await entryThesisMemoryService.shouldCreateIntent(
            config.userId,
            config.goalSessionId,
            snapshot.symbol,
            direction,
            entryZoneCenter,
            'M15'
          );

          if (!thesisCheck.allowed) {
            logger.warn(LogCategory.AI_TRADING, `[THESIS_FILTER] âŒ Filtered ${snapshot.symbol} ${direction}`, {
              reason: thesisCheck.reason,
              fingerprint: thesisCheck.fingerprint,
            });

            expiredThesisCount++;
            continue;
          }
        }

        // Symbol passed filter
        filteredSnapshots.push(snapshot);
        filteredDecisions.set(snapshot.symbol, decision);
      }

      logger.info(LogCategory.AI_TRADING, `[THESIS_FILTER] Filtered ${expiredThesisCount} expired theses. ${filteredSnapshots.length}/${tradeableSnapshots.length} symbols remain.`);

      // CCIP-2026-0510D: STALE-DATA-RETRY (early short-circuit).
      // If every decision this cycle was a pre-Alpha STALE_DATA abort (cold-start / weekend
      // warm-up), do NOT write scan_results, do NOT emit thought-stream events, and do NOT
      // show the "No Trades Found" modal. The data pipeline simply hasn't caught up yet â€”
      // retry on the next polling tick. Only after MAX_STALE_DATA_RETRIES do we fall through
      // and let the full no-trade flow run (which closes the session).
      {
        const preDecisions = Array.from(filteredDecisions.values()).filter(Boolean);
        const allPreAlphaStale = preDecisions.length > 0 && preDecisions.every((d: any) =>
          d?.abort_reason === 'STALE_DATA' || d?.pre_alpha_abort === true
        );
        if (allPreAlphaStale) {
          this.consecutiveStaleDataCycles += 1;
          if (this.consecutiveStaleDataCycles < this.MAX_STALE_DATA_RETRIES) {
            logger.warn(
              LogCategory.AI_TRADING,
              `[STALE-DATA-RETRY] All ${preDecisions.length} symbols aborted pre-Alpha for stale data ` +
              `(cycle ${this.consecutiveStaleDataCycles}/${this.MAX_STALE_DATA_RETRIES}). ` +
              `Short-circuiting scan: no scan_results write, no thought-stream, no modal. ` +
              `Will retry on next polling tick while candle cache warms up.`
            );
            return;
          }
          logger.error(
            LogCategory.AI_TRADING,
            `[STALE-DATA-RETRY] Reached ${this.MAX_STALE_DATA_RETRIES} consecutive stale-data cycles. ` +
            `Data pipeline appears offline â€” falling through to no-trade flow.`
          );
          // fall through to normal flow (which will close the session)
        } else if (preDecisions.length > 0) {
          // Mixed outcomes (or all-real) â€” reset retry counter.
          this.consecutiveStaleDataCycles = 0;
        }
      }

      // If all symbols were filtered, return early
      if (filteredSnapshots.length === 0) {
        logger.info(LogCategory.AI_TRADING, `[THESIS_FILTER] All symbols have expired theses. Waiting for new opportunities.`);
        await this.sendAIMessage(
          `ðŸ”’ All detected opportunities have recently been abandoned. Waiting for market structure to evolve before reassessing.`
        );
        return;
      }

      // ðŸ’­ THOUGHT STREAM: Emit comparing candidates
      try {
        const candidates = filteredSnapshots.map(snapshot => {
          const decision = filteredDecisions.get(snapshot.symbol);
          return {
            symbol: snapshot.symbol,
            confidence: decision?.confidence || 0,
            action: (decision?.action || (console.warn(`[CCIP-2026-0333] decision.action missing for ${snapshot.symbol} in thought-stream candidates`), 'UNKNOWN')) as 'BUY' | 'SELL' | 'WAIT' | 'NO_TRADE',
            score: decision?.confidence || 0
          };
        });
        await alphaThoughtStream.emitComparing(
          activeSession,
          config.userId,
          candidates
        );
      } catch (error) {
        logger.error(LogCategory.AI_TRADING, '[AlphaThoughts] Failed to emit comparing', { error });
      }

      // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
      // CALCULATE TPS SCORES FOR TIE-BREAKING (CONFIDENCE-DOMINANT FIX)
      // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
      // TPS scores are used ONLY for tie-breaking when confidence difference â‰¤5 points
      // Alpha's confidence remains the PRIMARY score
      const tpsScores = new Map<string, number>();

      try {
        for (const snapshot of filteredSnapshots) {
          const decision = filteredDecisions.get(snapshot.symbol);
          if (!decision || decision.action === 'NO_TRADE') {
            continue;
          }

          // Build TPS candidate from Alpha decision
          const candidate: TPSCandidate = {
            symbol: snapshot.symbol,
            direction: decision.action === 'SELL' ? 'SHORT' : 'LONG',
            // CCIP-2026-0427E-STYLE-CONSOLIDATION: Single-style platform.
            style: 'MICRO_INTRADAY',
            tradeConfidence: decision.confidence || 0,
            eqsNow: decision.entryQualityScore || 40,
            eqsRequired: 40,
            entryMode: decision.entryMode === 'immediate' ? 'EXECUTE_NOW' : 'WAIT_ENTRY',
            minutesSinceSignal: 0,
            atr: 0,
            distanceToEntryZoneATR: 0,
            momentumState: 'NORMAL',
            sessionId: config.goalSessionId,
            eqsProjected: undefined,
            projectionConfidence: undefined,
          };

          const evaluation = computeTPS(candidate);
          tpsScores.set(snapshot.symbol, evaluation.scores.total);

          if (import.meta.env.DEV) {
          }
        }

      } catch (tpsError) {
        logger.warn(LogCategory.AI_TRADING, 'Failed to calculate TPS scores, proceeding without tie-breaker enhancement', { error: tpsError });
        // Non-critical: Continue with confidence-only selection
      }

      // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
      // CCIP-MULTI-TRADE-TOP-N: Symbol selection
      // Single-trade mode â†’ selectBestSymbol (single winner, unchanged)
      // Multi-trade mode  â†’ selectTopNSymbols (up to N winners, same cycle)
      //
      // SSOT: config.multiTradeMode drives the branching.
      // Excluded symbols = symbols already open so we never double-trade a pair.
      // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
      const isMultiTradeMode = config.multiTradeMode ?? (config.maxConcurrentTrades > 1);
      const slotsAvailable = config.maxConcurrentTrades - tradeCount;

      let selectedWinners: Array<{ symbol: string; evaluation: import('./best-symbol-selector').SymbolEvaluation; rank: number }> = [];
      let allEvaluations: import('./best-symbol-selector').SymbolEvaluation[] = [];

      if (isMultiTradeMode && slotsAvailable > 1) {
        const openSymbolsInSession = new Set(this.openTrades.map(t => t.symbol));
        const topNResult = bestSymbolSelector.selectTopNSymbols(
          filteredSnapshots,
          filteredDecisions,
          slotsAvailable,
          tpsScores,
          openSymbolsInSession
        );
        selectedWinners = topNResult.winners;
        allEvaluations = topNResult.allEvaluations;

      } else {
        const bestSymbolResult = bestSymbolSelector.selectBestSymbol(
          filteredSnapshots,
          filteredDecisions,
          tpsScores
        );
        bestSymbolSelector.logEvaluationDetails(bestSymbolResult);
        allEvaluations = bestSymbolResult.allEvaluations;
        if (bestSymbolResult.selected && bestSymbolResult.symbol && bestSymbolResult.evaluation) {
          selectedWinners = [{ symbol: bestSymbolResult.symbol, evaluation: bestSymbolResult.evaluation, rank: 1 }];
        }
      }

      // ðŸ“Š SCAN RESULTS: Store scan outcome for user visibility
      const scanEndTime = Date.now();
      const scanDurationMs = scanEndTime - orchestratorStartTime;
      try {
        const eligibleEvaluations = allEvaluations;

        // CCIP-2026-0410A / CCIP-2026-0327C: Include ALL decisions (including NO_TRADE) in
        // allCandidates so users can see what Alpha was thinking for every symbol.
        // execution_status: EXECUTED (Alpha called BUY/SELL), NO_TRADE_GENUINE, NO_TRADE_LEAN.
        // BLOCKED_BY_FLOOR is retired â€” no confidence number gates Alpha's execution.
        const allCandidates: ScanCandidate[] = eligibleEvaluations.length > 0
          ? eligibleEvaluations.map(evaluation => ({
              symbol: evaluation.symbol,
              action: evaluation.omegaDecision?.action === 'WAIT'
                ? 'WAIT'
                : (evaluation.omegaDecision?.action || (console.warn(`[CCIP-2026-0333] omegaDecision.action missing for ${evaluation.symbol} in allCandidates`), 'UNKNOWN')) as 'BUY' | 'SELL' | 'WAIT',
              confidence: evaluation.primaryScore || 0,
              score: evaluation.primaryScore || 0,
              reasoning: evaluation.reasoning?.join('. ') || '',
              trend: evaluation.snapshot?.trend,
              volatility: evaluation.snapshot?.volatility,
              adversarialLevel: evaluation.snapshot?.adversarial?.level
            }))
          : Array.from(filteredDecisions.entries())
              .filter(([, dec]) => dec?.action != null)
              .map(([symbol, dec]) => {
                const snapshot = filteredSnapshots.find(s => s.symbol === symbol);
                const action = dec!.action;
                const confidence = dec?.confidence || 0;
                // CCIP-2026-0410A: BLOCKED_BY_FLOOR retired. Alpha calls BUY/SELL = EXECUTED, always.
                let executionStatus: ScanCandidate['execution_status'];
                if (action === 'BUY' || action === 'SELL') {
                  executionStatus = 'EXECUTED';
                } else {
                  executionStatus = dec?.execution_status ?? (confidence > 0 ? 'NO_TRADE_GENUINE' : 'NO_TRADE_LEAN');
                }
                return {
                  symbol,
                  action: (action === 'WAIT' ? 'WAIT' : action) as ScanCandidate['action'],
                  confidence,
                  score: confidence,
                  reasoning: dec?.reasoning || '',
                  trend: snapshot?.trend,
                  volatility: snapshot?.volatility,
                  adversarialLevel: snapshot?.adversarial?.level,
                  execution_status: executionStatus,
                  directional_lean: dec?.directional_lean,
                  lean_confidence: dec?.lean_confidence,
                };
              });

        const topCandidate = allCandidates.find(c => c.execution_status === 'EXECUTED') || allCandidates[0] || null;
        const topCandidateDecision = topCandidate ? filteredDecisions.get(topCandidate.symbol) : null;
        // CCIP-2026-0410A: No confidence gate â€” rejection reason is only structural
        const rejectionReason = selectedWinners.length === 0
          ? 'No symbols passed selection criteria'
          : null;

        await scanResultsManager.storeScanResult({
          sessionId: activeSession!,
          scanTimestamp: new Date(scanEndTime),
          scanDurationMs,
          symbolsEvaluated: filteredSnapshots.length,
          topCandidate,
          rejectionReason,
          allCandidates,
          userId: config.userId
        });

        // ðŸ’­ THOUGHT STREAM: Emit per-symbol reasoning before final decision
        try {
          for (const [sym, dec] of filteredDecisions.entries()) {
            if (dec?.reasoning) {
              await alphaThoughtStream.emitSymbolReasoning(
                activeSession,
                config.userId,
                sym,
                dec.action || (console.warn(`[CCIP-2026-0333] dec.action missing for ${sym} in emitSymbolReasoning`), 'UNKNOWN'),
                dec.confidence || 0,
                dec.reasoning
              );
            }
          }
        } catch (error) {
          logger.error(LogCategory.AI_TRADING, '[AlphaThoughts] Failed to emit per-symbol reasoning', { error });
        }

        // ðŸ’­ THOUGHT STREAM: Emit final decision (use top winner or no-trade)
        try {
          if (selectedWinners.length > 0) {
            const topWinner = selectedWinners[0];
            const topDecision = topWinner.evaluation.omegaDecision;
            await alphaThoughtStream.emitFinalDecision(
              activeSession,
              config.userId,
              {
                selected: true,
                symbol: topWinner.symbol,
                action: topDecision.action as 'BUY' | 'SELL' | 'WAIT' | 'NO_TRADE',
                confidence: topDecision.confidence,
                entry: topDecision.entry,
                reasoning: `${selectedWinners.length > 1 ? `Top-${selectedWinners.length} multi-trade: ` : ''}${topWinner.symbol} selected with ${topDecision.confidence}% confidence`
              }
            );
          } else {
            const perSymbolSummary = Array.from(filteredDecisions.entries())
              .map(([sym, dec]) => `${sym}: ${dec?.action || 'UNKNOWN'} ${dec?.confidence || 0}% - ${dec?.reasoning || 'no reasoning'}`)
              .join(' | ');
            await alphaThoughtStream.emitFinalDecision(
              activeSession,
              config.userId,
              {
                selected: false,
                symbol: null,
                reasoning: perSymbolSummary || 'No quality setups found'
              }
            );
          }
        } catch (error) {
          logger.error(LogCategory.AI_TRADING, '[AlphaThoughts] Failed to emit final decision', { error });
        }
      } catch (error) {
        logger.error(LogCategory.AI_TRADING, '[SCAN RESULTS] Failed to store scan result', { error });
      }

      if (selectedWinners.length === 0) {
        logger.debug(LogCategory.AI_TRADING, 'ðŸš« No symbols passed selection criteria');

        // ENTRY-MONITOR-GUARD: If the entry monitor is actively waiting for zone entry,
        // do NOT fire the no-trade event. The session is not over â€” we found a setup and
        // are waiting for pullback. Firing emitNoTradeEvent here would kill the session
        // while the monitor is still watching.
        if (this.hasActiveEntryIntent) {
          logger.info(
            LogCategory.AI_TRADING,
            '[Entry Monitor] No new winners found, but active entry intent exists â€” suppressing NO_TRADE event. Entry monitor remains active.'
          );
          return;
        }

        // CCIP-2026-0510D: Upstream stale-data short-circuit has already handled the
        // retry-before-give-up case. If we reach here with all-stale decisions, it means
        // we exhausted MAX_STALE_DATA_RETRIES and are intentionally falling through to
        // close the session.

        const snapshotsBySymbol = new Map<string, SymbolSnapshot>();
        snapshotResult.snapshots.forEach(snapshot => {
          snapshotsBySymbol.set(snapshot.symbol, snapshot);
        });

        const detailedMessage = this.buildDetailedEvaluationMessage(
          snapshotsBySymbol,
          omegaDecisions
        );

        await this.sendAIMessage(detailedMessage);
        const rejectionContext = this.buildRejectionContext(omegaDecisions, snapshotResult.snapshots);
        this.emitNoTradeEvent(rejectionContext);
        return;
      }

      // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
      // CCIP-MULTI-TRADE-TOP-N: Audit log â€” record which pairs were selected
      // and how many slots were available. Non-blocking (never stops execution).
      // â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
      try {
        await supabase.from('multi_trade_execution_audit').insert({
          session_id: activeSession!,
          user_id: config.userId,
          slots_available: slotsAvailable,
          eligible_count: allEvaluations.length,
          selected_symbols: selectedWinners.map(w => w.symbol),
          selected_confidences: selectedWinners.map(w => w.evaluation.primaryScore),
          trades_executed: 0,
          early_exit_suppressed: isMultiTradeMode,
          notes: `Top-${selectedWinners.length} of ${allEvaluations.length} eligible`
        });
      } catch (auditError) {
        logger.warn(LogCategory.AI_TRADING, '[Multi-Trade Audit] Failed to insert audit row (non-blocking)', { error: auditError });
      }

      // ITERATE over selected winners â€” in multi-trade mode execute all of them,
      // in single-trade mode the array has exactly one element (no behaviour change).
      const sessionRecord = await (async () => {
        const { data, error } = await supabase
          .from('goal_sessions')
          .select('*')
          .eq('id', activeSession!)
          .single();
        if (error || !data) {
          logger.error(LogCategory.AI_TRADING, '[Trade Execution] Failed to fetch goal_session record', { error, sessionId: activeSession });
          await this.sendAIMessage('âš ï¸ System error: Could not load session data. Trade execution blocked to protect account.');
          return null;
        }
        return data;
      })();

      if (!sessionRecord) return;

      for (const winner of selectedWinners) {
        // Re-verify DB trade count before each execution in the loop (prevents
        // race condition if a prior iteration in this same cycle already wrote).
        const { count: currentDbCount } = await supabase
          .from('goal_session_trades')
          .select('*', { count: 'exact', head: true })
          .eq('goal_session_id', activeSession!)
          .eq('status', 'open');

        if ((currentDbCount || 0) >= config.maxConcurrentTrades) {
          logger.debug(LogCategory.AI_TRADING, `[TOP-N LOOP] Max trades (${config.maxConcurrentTrades}) reached mid-loop â€” stopping`);
          break;
        }

        const selectedSymbol = winner.symbol;
        let decision = winner.evaluation.omegaDecision;

      // âœ… SSOT PRECISION FIX: Round all prices to correct decimal places
      // This prevents "SL/TP precision exceeds X decimal places" validation errors
      const priceContextResult = createTradeContext(selectedSymbol);
      if (priceContextResult.success && priceContextResult.context) {
        decision = roundAlphaDecisionPrices(decision, priceContextResult.context);
        logger.debug(LogCategory.AI_TRADING, `âœ… SSOT: Rounded prices for ${selectedSymbol} (${priceContextResult.context.decimalPlaces} decimals)`);
      } else {
        logger.warn(LogCategory.AI_TRADING, `âš ï¸ Could not round prices for ${selectedSymbol}: ${priceContextResult.error}`);
      }

      logger.debug(LogCategory.AI_TRADING, `ðŸŽ¯ SELECTED: ${selectedSymbol} | ${decision.action} @ ${decision.confidence}%`);

      if (decision.action === 'NO_TRADE') {
        logger.debug(
          LogCategory.AI_TRADING,
          `Alpha returned NO_TRADE for ${selectedSymbol}. Setup not ready â€” skipping to next winner.`
        );
        continue;
      }

      if (this.openTrades.length >= config.maxConcurrentTrades) {
        logger.debug(LogCategory.AI_TRADING, 'Max concurrent trades reached');
        break;
      }

      if (!this.allowNewTrades) {
        logger.debug(LogCategory.AI_TRADING, 'â¸ï¸ Timeframe expired - not opening new trades');
        break;
      }

      // CCIP-2026-0410A: Alpha is the hunter. If he calls BUY or SELL, that decision executes.
      // No confidence number may block execution. The only valid non-execution outcome is Alpha's own NO_TRADE.

      const snapshot = winner.evaluation.snapshot;

      // DEFENSIVE: Validate snapshot has candle data
      if (!snapshot.recentCandles || snapshot.recentCandles.length === 0) {
        logger.error(LogCategory.AI_TRADING, `âŒ Snapshot missing candle data for ${selectedSymbol}`);
        continue;
      }

      const latestCandle = snapshot.recentCandles[snapshot.recentCandles.length - 1];

      // FINAL CHECK: Ensure we're not exceeding max trades (prevents race conditions)
      if (this.openTrades.length >= config.maxConcurrentTrades) {
        logger.debug(LogCategory.AI_TRADING, `BLOCKED: Already at max trades (${config.maxConcurrentTrades})`);
        await this.sendAIMessage(`Max trades (${config.maxConcurrentTrades}) limit reached. Pausing new trade scans to preserve credits. Monitoring open positions only.`);
        break;
      }

      // âœ… PHASE 2 REFACTOR: Use ProfessionalRiskManager (SSOT for position sizing)
      // Replaces direct calculateLotSizeFromDollarRisk() and calculateGoalAwareLotSize() calls
      // This ensures Kelly Criterion, EV Gating, volatility adjustments, correlation checks,
      // market condition risk, and progressive risk scaling are ALL applied consistently

      const { professionalRiskManager } = await import('./professional-risk-manager');
      const pipInfo = getCurrencyPipInfo(selectedSymbol);
      const stopPips = calculatePipDistance(selectedSymbol, decision.entry, decision.stopLoss);
      const takeProfitPips = calculatePipDistance(selectedSymbol, decision.entry, decision.takeProfit);

      // CCIP-2026-0528C: Per-trade risk division in multi-trade mode.
      // User's total risk budget is divided equally among the number of trades Alpha finds.
      // e.g., $1500 budget with 3 trades = $500 risk per trade.
      let baseRiskPercent: number;
      if (config.dollarRisk) {
        const tradesInThisCycle = selectedWinners.length || 1;
        const isMultiTrade = config.multiTradeMode ?? (config.maxConcurrentTrades > 1);
        const riskPerTrade = isMultiTrade ? config.dollarRisk / tradesInThisCycle : config.dollarRisk;
        baseRiskPercent = (riskPerTrade / config.initialBalance) * 100;
      } else {
        baseRiskPercent = getRiskPercentage(config.riskMode);
      }

      const riskAssessment = await professionalRiskManager.evaluateTrade({
        userId: this.config!.userId,
        symbol: selectedSymbol,
        direction: decision.action === 'BUY' ? 'long' : 'short',
        currentBalance: config.initialBalance,
        baseRiskPercent: baseRiskPercent / 100, // Convert to decimal (1% = 0.01)
        stopLossPips: stopPips,
        takeProfitPips: takeProfitPips,
        currentATR: snapshot.atr.value,
        goalSessionId: this.activeSession,
        riskMode: config.riskMode
      });

      if (!riskAssessment.approved) {
        await this.sendAIMessage(
          `âš ï¸ Trade opportunity on ${selectedSymbol} rejected by risk management:\n\n` +
          riskAssessment.criticalWarnings.join('\n') + '\n\n' +
          `Recommendations:\n` + riskAssessment.recommendations.join('\n')
        );
        logger.info(LogCategory.AI_TRADING, `Trade rejected by ProfessionalRiskManager: ${selectedSymbol}`);
        continue;
      }

      // Extract approved position size from ProfessionalRiskManager
      const lotSize = riskAssessment.recommendedLotSize;
      const adjustedRiskPercent = riskAssessment.adjustedRiskPercent * 100; // Convert back to percentage

      // Calculate expected profit at Alpha's TP
      const alphaTPPips = takeProfitPips;
      const dollarPerPip = calculateDollarPerPip(selectedSymbol, lotSize);
      const expectedProfitAtCommonMove = takeProfitPips * dollarPerPip;

      // Estimate trades needed to reach goal (remainingGoal already declared above)
      const estimatedTradesNeeded = Math.ceil(remainingGoal / expectedProfitAtCommonMove);

      // âœ… SSOT FIX: Defensive null checks in reasoning string
      const reasoning = `ProfessionalRiskManager approved: ${(lotSize ?? 0).toFixed(2)} lots (${(adjustedRiskPercent ?? 0).toFixed(2)}% risk). ` +
        `Kelly Edge: ${riskAssessment.detailedBreakdown?.kelly?.edgeStrength ?? 'N/A'}. ` +
        `EV: ${(riskAssessment.detailedBreakdown?.evGate?.expectedValue ?? 0).toFixed(1)} pips/trade. ` +
        `Expected profit at TP: $${(expectedProfitAtCommonMove ?? 0).toFixed(2)}.`;

      // Log if any warnings were issued (but not blocking)
      if (riskAssessment.criticalWarnings.length > 0) {
      }

      // âœ… SSOT FIX: Add defensive null checks before toFixed() calls
      // Calculate profit expectations (alphaTPPips already calculated above in takeProfitPips)
      const dollarPerPipAtLotSize = calculateDollarPerPip(selectedSymbol, lotSize);
      const expectedProfitAtAlphaTP = (takeProfitPips || 0) * (dollarPerPipAtLotSize || 0);
      const progressPercent = remainingGoal > 0 ? (expectedProfitAtAlphaTP / remainingGoal) * 100 : 0;

      if (import.meta.env.DEV) {
        // âœ… SSOT FIX: Defensive null checks to prevent "Cannot read toFixed of undefined"
        const safeLotSize = lotSize ?? 0;
        const safeTakeProfitPips = takeProfitPips ?? 0;
        const safeExpectedProfit = expectedProfitAtAlphaTP ?? 0;
      }

      // CCIP-2026-03-15: TTF calculator removed. Alpha owns duration via estimated_duration_minutes.
      // ATR in pips and session context still needed for style resolver.
      const { currentSession } = calculateSessionContext();
      const atrPips = (snapshot.atr.value || (10 * pipInfo.pipValue)) / pipInfo.pipValue;
      const spreadPips = (snapshot.spread || 0) / pipInfo.pipValue;

      // Resolve Alpha's style intent to executable trading mode
      const atrPercent = snapshot.atr.value / snapshot.price;
      const sessionTypeMap: Record<string, 'asian' | 'london' | 'nyse'> = {
        'london': 'london',
        'ny': 'nyse',
        'overlap': 'london',
        'asian': 'asian',
        'sydney': 'asian',
        'closed': 'asian'
      };

      const styleResolution = executionStyleResolver.resolve({
        // CCIP-2026-0427E-STYLE-CONSOLIDATION: Single-style platform.
        requestedStyle: (decision.resolvedStyle as any) || 'MICRO_INTRADAY',
        riskMode: goalContext.riskMode?.toUpperCase() as 'LOW' | 'MEDIUM' | 'HIGH',
        atrPercent,
        sessionType: sessionTypeMap[currentSession]
      });

      const tradingMode: TradingMode = styleResolution.executionMode;

      // âœ… ALPHA AUTHORITY MODEL: Log the immutable style

      // ðŸŽ¯ GOAL FEASIBILITY CHECK - Prevents forcing trades in low volatility / unrealistic goals

      const { typicalATR, dailyATR } = await this.calculateHistoricalATR(selectedSymbol);
      const currentATRValue = snapshot.atr.value;

      const feasibilityInput = {
        userId: config.userId,
        sessionId: activeSession!,
        goalAmount: goalContext.targetGoal,
        currentProgress: goalContext.currentProgress,
        accountBalance: goalContext.currentBalance,
        symbol: selectedSymbol,
        currentATR: currentATRValue,
        typicalATR,
        dailyATR,
        currentSpread: snapshot.spread,
        currentPrice: decision.entry,
        // CRITICAL FIX: Pass user's Trade Style risk selection for accurate feasibility calculation
        dollarRisk: config.dollarRisk,
        tradeStyle: config.tradeStyle,
      };

      const feasibilityResult = await GoalFeasibilityResolver.analyzeFeasibility(feasibilityInput);

      // Handle BLOCK tier - Goal exceeds safe limits
      if (!feasibilityResult.feasible && feasibilityResult.tier === 'BLOCK_WITH_ALTERNATIVES') {
        await this.sendAIMessage(
          `ðŸš« Goal Not Feasible\n\n` +
          `${feasibilityResult.blockReason}\n\n` +
          `ðŸ’¡ Suggestions:\n${feasibilityResult.alternativeSuggestions?.map(s => `  â€¢ ${s}`).join('\n') || ''}`
        );
        continue;
      }

      // Handle WAIT tier - Market too quiet or opportunity not meaningful
      if (!feasibilityResult.feasible && feasibilityResult.tier === 'WAIT_FOR_VOLATILITY') {
        await this.sendAIMessage(`â¸ï¸ ${feasibilityResult.waitReason}`);
        continue;
      }

      // âœ… ARCHITECTURAL FIX: Feasibility is ADVISORY ONLY - Alpha has final authority
      // Philosophy: "Reduced profit > NO_TRADE" means Alpha can proceed with ANY feasible setup
      // Auto-reduction logic REMOVED per CCIP - no silent TP/SL mutation allowed
      let downshiftedProposal: DownshiftProposal | undefined;
      let adjustedTakeProfit = decision.takeProfit; // Keep Alpha's original TP
      let adjustedExpectedProfit = expectedProfitAtAlphaTP; // Keep Alpha's original profit estimate

      if (feasibilityResult.feasible && feasibilityResult.tier === 'EXECUTE_REDUCED' && feasibilityResult.proposal) {
        // CHANGED: Log advisory but DO NOT auto-reduce

        const reducedProposal = feasibilityResult.proposal as any;

        // Send ADVISORY message only - no execution changes
        await this.sendAIMessage(
          `â„¹ï¸ Feasibility Advisory\n\n` +
          `${reducedProposal.advisoryMessage}\n\n` +
          `ðŸ“Š Reason: ${reducedProposal.reason}\n` +
          `ðŸ“‰ Suggested goal: $${reducedProposal.reducedGoal.toFixed(2)}\n` +
          `ðŸ“ˆ Retention: ${(reducedProposal.retentionPercent * 100).toFixed(0)}%\n\n` +
          `ðŸŽ¯ Alpha's Decision: Proceeding with original TP (Alpha has FINAL AUTHORITY)`
        );

      }
      // âœ… ARCHITECTURAL FIX: DOWNSHIFT tier is now ADVISORY ONLY
      // Alpha already chose the TP - downshift suggestions are informational
      else if (feasibilityResult.feasible && feasibilityResult.proposal) {

        downshiftedProposal = feasibilityResult.proposal;

        // Log advisory but DO NOT ask Alpha to re-confirm or modify TP
        await this.sendAIMessage(
          `â„¹ï¸ Feasibility Advisory\n\n` +
          `Feasibility suggests adjusted goal: $${downshiftedProposal.adjustedGoal.toFixed(2)} (${(downshiftedProposal.retentionPercent * 100).toFixed(0)}% retention)\n\n` +
          `Reasons:\n${downshiftedProposal.reasonsForDownshift.map(r => `  â€¢ ${r}`).join('\n')}\n\n` +
          `ðŸŽ¯ Alpha's Decision: Proceeding with original TP (Alpha sovereignty preserved)`
        );

      } else if (feasibilityResult.feasible) {
      }

      // Eligibility checking is now handled by alpha-trade-executor (unified-risk-authority)

      let calculatedLotSize = lotSize;

      // Build comprehensive reasoning that explains the trade plan
      const tradeReasoningAddendum = `\n\nðŸ’° GOAL PROGRESS CONTEXT:\n` +
        `Remaining to Goal: $${goalContext.remainingGoal.toFixed(2)}\n` +
        `This Trade Target: $${adjustedExpectedProfit.toFixed(2)} (${((adjustedExpectedProfit / goalContext.remainingGoal) * 100).toFixed(0)}% progress)\n` +
        `${downshiftedProposal ? `ðŸ”„ Goal Adjusted: ${(downshiftedProposal.retentionPercent * 100).toFixed(0)}% retention (Alpha approved)\n` : ''}` +
        `${estimatedTradesNeeded > 1 ?
          `Multi-Trade Strategy: Estimated ${estimatedTradesNeeded} trades needed at realistic market-based TPs` :
          `Single-Trade Strategy: Goal achievable in this trade if TP is reached`}\n` +
        `\nTP Strategy: ${this.reasoningToString(decision.reasoning).includes('liquidity') ? 'Liquidity-based placement' : 'Market structure-based placement'}`;

      // ðŸš¨ CRITICAL PRE-EXECUTION SAFETY CHECK
      // stopPips already declared above in refactoring code
      const dollarPerPipCalc = calculateDollarPerPip(selectedSymbol, calculatedLotSize);
      const calculatedRisk = stopPips * dollarPerPipCalc;

      // PHASE 2: Use SSOT constant for maximum risk (already imported at top)
      const maxSafeRisk = config.initialBalance * TRADING_CONSTANTS.RISK_PERCENTAGES.MAX_PER_TRADE; // 0.10 (10%)

      if (import.meta.env.DEV) {
      }

      if (calculatedRisk > maxSafeRisk) {

        // âœ… FIX: Use asset-specific dollarPerPipPerLot (NOT hardcoded * 10)
        const pipInfo = getCurrencyPipInfo(selectedSymbol);
        const safeLotSize = maxSafeRisk / (stopPips * pipInfo.dollarPerPipPerLot);
        calculatedLotSize = Math.max(0.01, Math.round(safeLotSize * 100) / 100);

        await this.sendAIMessage(
          `âš ï¸ Position size safety override activated!\n\n` +
          `Original calculation would risk $${calculatedRisk.toFixed(2)} (too high).\n` +
          `Reduced to ${calculatedLotSize.toFixed(2)} lots for safe risk of ~$${maxSafeRisk.toFixed(2)}.`
        );
      } else {
      }

      // âœ… DEFENSIVE VALIDATION: Ensure only valid trade directions reach execution
      if (decision.action !== 'BUY' && decision.action !== 'SELL') {
        logger.error(
          LogCategory.AI_TRADING,
          `ðŸš¨ CRITICAL: Invalid trade direction '${decision.action}' reached execution flow. This should never happen!`
        );
        await this.sendAIMessage(
          `âš ï¸ System Error: Invalid trade direction detected. ` +
          `This has been logged and execution was blocked to protect your account.`
        );
        return;
      }

      const tradeDirection = decision.action.toLowerCase() as 'buy' | 'sell';

      const trade: SimulatedTrade = {
        id: `trade-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
        symbol: selectedSymbol,
        timeframe: config.timeframe,
        direction: tradeDirection,
        entryTime: new Date(),
        entryPrice: decision.entry,
        stopLoss: decision.stopLoss,
        takeProfit: adjustedTakeProfit, // âœ… Uses adjusted TP if goal was downshifted
        positionSize: calculatedLotSize,
        confidence: decision.confidence,
        reasoning: this.reasoningToString(decision.reasoning) + tradeReasoningAddendum, // Include goal progress context
        triggerType: 'multi_symbol_best_opportunity',
        maxHoldMinutes: 240,
        pnl: 0,
        outcome: 'open'
      };

      // Calculate R:R for proper trade signal with validation
      const rrValidation = calculateAndValidateRR(
        selectedSymbol,
        trade.entryPrice,
        trade.stopLoss,
        trade.takeProfit,
        trade.direction
      );

      const { riskReward, riskPips, rewardPips } = rrValidation;
      // dollarPerPip already used above - calculate fresh for this position size
      const dollarPerPipForProfit = calculateDollarPerPip(selectedSymbol, trade.positionSize);
      const expectedProfit = rewardPips * dollarPerPipForProfit;

      // Log any validation warnings
      if (!rrValidation.validation.isValid) {
        logger.warn(LogCategory.AI_TRADING, `R:R validation warnings for ${selectedSymbol}:`);
        rrValidation.validation.warnings.forEach(w => logger.warn(LogCategory.AI_TRADING, `  - ${w}`));
      }

      // CCIP GOVERNANCE (2026-02-16): Alpha is SOLE AUTHORITY for all TP values.
      // TP1/TP2 are set by Alpha in coordinator-alpha.ts and passed through decision object.
      // The goal session engine does NOT compute or override TP values.
      // decision.tp1Price and decision.tp2Price are Alpha's choices.
      logger.info(
        LogCategory.AI_TRADING,
        `[Alpha TP Authority] ${selectedSymbol}: TP1=${decision.tp1Price ? formatCurrencyPrice(selectedSymbol, decision.tp1Price) : 'N/A'} | TP2=${decision.tp2Price ? formatCurrencyPrice(selectedSymbol, decision.tp2Price) : 'N/A (SCALP)'} | takeProfit=${formatCurrencyPrice(selectedSymbol, decision.takeProfit)}`
      );

      // âœ… SSOT FIX: Create TradeContext before execution
      const tradeContextResult = createTradeContext(selectedSymbol);
      if (!tradeContextResult.success || !tradeContextResult.context) {
        logger.error(LogCategory.AI_TRADING, `[SSOT] Failed to create TradeContext for ${selectedSymbol}: ${tradeContextResult.error}`);
        throw new Error(`TradeContext creation failed: ${tradeContextResult.error}`);
      }
      const tradeContext = tradeContextResult.context;
      logger.info(LogCategory.AI_TRADING, `[SSOT] TradeContext created for ${selectedSymbol} (hash: ${tradeContext.profileHash})`);

      // âœ… SSOT: Execute trade using alphaTradeExecutor (unified execution authority)
      // alphaTradeExecutor provides:
      // - Multi-layer validation (Core + Capacity + Risk + Price + Database)
      // - CCIP-compliant audit logging
      // - Consistent error handling across all execution modes

      // ENTRY MONITOR GATE: Delegate to resolveExecutionMode() â€” the SSOT gate authority.
      // resolveExecutionMode checks all four wait variants and the user toggle in one place.
      const alphaEntryMode = decision.entry_mode;
      const { executionMode, entryMonitorGateActive, monitorRequiredDetails } = await this.resolveExecutionMode(
        { ...decision, symbol: selectedSymbol },
        config.userId,
        activeSession!
      );

      // CCIP-2026-0429A: Alpha found a deferred setup but the user's monitor is off.
      // Write an audit record visible in AlphaScanningFeed and surface as upgrade prompt.
      if (executionMode === 'MONITOR_REQUIRED' && monitorRequiredDetails) {
        logger.info(
          LogCategory.AI_TRADING,
          `[CCIP-2026-0429A] MONITOR_REQUIRED â€” Alpha found ${monitorRequiredDetails.action} on ${selectedSymbol}, monitor off. Writing upgrade prompt record.`,
          { symbol: selectedSymbol, confidenceTier: monitorRequiredDetails.confidenceTier }
        );
        await this.writeMonitorRequiredRecord(
          monitorRequiredDetails,
          activeSession!,
          config.userId,
          monitorRequiredDetails.waitReasoning
        );
        return; // No execution â€” user sees the upgrade card
      }

      // CCIP-2026-0321A supersedes CCIP-2026-0320A.
      // Entry deviation enforcement is Alpha-owned and handled exclusively inside
      // AlphaTradeExecutor.executeImmediate(). Alpha states max_entry_deviation_pips
      // per-trade based on pair speed and structural precision. The executor respects
      // that value (with per-asset-class fallbacks) and shifts SL/TP to preserve
      // geometry when within tolerance, or cancels the setup when exceeded.
      // DO NOT add a pre-executor deviation check here â€” it would fire before Alpha's
      // tolerance is consulted and would use wrong thresholds for metals/indices.

      logger.info(
        LogCategory.AI_TRADING,
        `[Trade Execution] Alpha entry_mode="${alphaEntryMode ?? 'unset'}" -> mode=${executionMode} (gate=${entryMonitorGateActive})`,
        { symbol: selectedSymbol, alphaEntryMode, executionMode, entryMonitorGateActive }
      );

      const executionResult = await alphaTradeExecutor.execute({
        decision,
        tradeContext,
        userId: config.userId,
        sessionId: activeSession!,
        session: sessionRecord,
        mode: executionMode,
        snapshotTimestamp: new Date(),
        regimeSnapshot: snapshot.regime,
        adversarialState: snapshot.adversarial
      });

      if (executionResult.success) {
        if (executionResult.isMonitoring) {
          // Entry intent created â€” trade is pending zone confirmation.
          // The autonomous-entry-monitor will execute when conditions are met.
          // Mark session as having an active intent (but NOT as trade-executed yet).
          // ENTRY-MONITOR-GUARD: Set the flag so subsequent polling cycles are
          // suppressed until the intent resolves (executed or cancelled/expired).
          this.hasActiveEntryIntent = true;
          logger.info(
            LogCategory.AI_TRADING,
            `[Entry Monitor] Intent created for ${selectedSymbol} â€” waiting for zone entry (mode=${alphaEntryMode}). Scan cycles suppressed until entry resolves.`,
            { symbol: selectedSymbol, entryMonitorGateActive }
          );
          return; // Exit this scan cycle â€” monitor will handle execution
        }

        tradeExecuted = true;
        // CRITICAL: Update trade ID to match database UUID before registration
        trade.id = executionResult.tradeId!;
        // SSOT: registerExecutedTrade() is the single authority for setting
        // tradeExecutedInSession=true and pushing to openTrades. Both paths use this.
        this.registerExecutedTrade(trade);
        logger.debug(LogCategory.AI_TRADING, `Trade ${this.openTrades.length}/${config.maxConcurrentTrades} added with DB ID: ${trade.id}`);
        logger.info(LogCategory.AI_TRADING, `âœ… Trade executed: ${selectedSymbol} ${trade.direction} @ ${trade.entryPrice} (confidence: ${trade.confidence}%)`);

        // Track goal feasibility decision for analytics
        if (downshiftedProposal) {
          try {
            // Ensure retention_percent is within valid range [0, 1]
            const clampedRetention = Math.max(0, Math.min(1, downshiftedProposal.retentionPercent));

            // Handle both DownshiftProposal and ReducedGoalProposal types
            const isDownshiftProposal = 'adjustedGoal' in downshiftedProposal;
            const isReducedGoalProposal = 'reducedGoal' in downshiftedProposal;

            const adjustedGoal = isDownshiftProposal
              ? (downshiftedProposal as any).adjustedGoal
              : isReducedGoalProposal
              ? (downshiftedProposal as any).reducedGoal
              : 0;

            const originalGoal = isDownshiftProposal
              ? (downshiftedProposal as any).originalGoal
              : config.goalAmount;

            const reasonsForDownshift = isDownshiftProposal
              ? (downshiftedProposal as any).reasonsForDownshift
              : isReducedGoalProposal
              ? [(downshiftedProposal as any).reason]
              : ['Unknown downshift reason'];

            const { data, error } = await supabase.from('goal_feasibility_tracking').insert({
              user_id: config.userId,
              session_id: activeSession!,
              trade_id: trade.id,
              original_goal: originalGoal,
              adjusted_goal: adjustedGoal,
              retention_percent: clampedRetention,
              reasons_for_downshift: reasonsForDownshift,
              alpha_affirmed: true,
              market_context: {
                symbol: selectedSymbol,
                currentATR: currentATRValue,
                typicalATR,
                dailyATR,
                spread: snapshot.spread,
                volatilityContext: feasibilityResult.volatilityContext
              }
            });

            if (error) {
              logger.error(LogCategory.AI_TRADING, 'âŒ Feasibility tracking insert failed:', {
                error,
                errorMessage: error.message,
                errorDetails: error.details,
                errorHint: error.hint,
                proposalData: {
                  original_goal: originalGoal,
                  adjusted_goal: adjustedGoal,
                  retention_percent: clampedRetention,
                  user_id: config.userId,
                  session_id: activeSession,
                  trade_id: trade.id,
                  proposalType: isDownshiftProposal ? 'DownshiftProposal' : 'ReducedGoalProposal'
                }
              });
            } else {
              logger.debug(LogCategory.AI_TRADING, 'ðŸ“Š Feasibility tracking recorded successfully');
            }
          } catch (error) {
            logger.error(LogCategory.AI_TRADING, 'Failed to record feasibility tracking (exception)', { error });
          }
        }

        // Increment trade counter in database
        try {
          const { data: sessionData, error: fetchError } = await supabase
            .from('goal_sessions')
            .select('trades_in_session, multi_trade_enabled')
            .eq('id', activeSession)
            .single();

          if (fetchError) {
            logger.error(LogCategory.AI_TRADING, 'Failed to fetch session data for trade counter', { fetchError });
          } else {
            const newTradeCount = (sessionData?.trades_in_session || 0) + 1;
            const multiTradeEnabled = sessionData?.multi_trade_enabled || false;

            const { error: updateError } = await supabase
              .from('goal_sessions')
              .update({
                trades_in_session: newTradeCount,
                last_trade_id: trade.id
              })
              .eq('id', activeSession);

            if (updateError) {
              logger.error(LogCategory.AI_TRADING, 'Failed to update trade counter', { updateError });
            } else {
              logger.debug(LogCategory.AI_TRADING, `âœ… Trade counter updated: ${newTradeCount} (multi-trade: ${multiTradeEnabled})`);
            }

            // If max trades reached AND multi-trade is DISABLED, just monitor (don't show dialog yet)
            if (this.openTrades.length >= config.maxConcurrentTrades && !multiTradeEnabled) {
              logger.info(LogCategory.AI_TRADING, 'ðŸ›‘ Max trades reached in single-trade mode - monitoring position');

              const entryMessage = `âœ… Trade executed successfully!\n\n` +
                `ðŸŽ¯ Position opened: ${selectedSymbol} ${decision.action}\n` +
                `ðŸ’° Entry: ${decision.entry.toFixed(5)} | SL: ${decision.stopLoss.toFixed(5)} | TP: ${decision.takeProfit.toFixed(5)}\n` +
                `ðŸ“Š Expected R:R = ${riskReward.toFixed(2)}:1 ($${expectedProfit.toFixed(2)})\n\n` +
                `ðŸ‘€ Now monitoring this position until it hits TP or SL.\n` +
                `I'll let you know when it closes and we can decide on next steps.`;

              await this.sendAIMessage(entryMessage);

              // Log notification for audit trail
              await this.logNotification(
                'signal',
                `Trade Opened: ${selectedSymbol} ${decision.action}`,
                entryMessage,
                'urgent',
                {
                  trade_id: trade.id,
                  symbol: selectedSymbol,
                  direction: decision.action,
                  entry: decision.entry,
                  stop_loss: decision.stopLoss,
                  take_profit: decision.takeProfit,
                  position_size: trade.positionSize,
                  confidence: decision.confidence,
                  risk_reward: riskReward,
                  expected_profit: expectedProfit
                }
              );

              continue; // Skip summary message for single-trade mode max-reached path
            }
          }
        } catch (error) {
          logger.error(LogCategory.AI_TRADING, 'Error updating trade counter', { error });
        }
      } else {
        // CCIP-2026-0520A: Execution blocked on THIS pair â€” try next candidate.
        // A single pair failure (deviation, validation, etc.) does NOT halt the session.
        // Only after ALL winners in the list fail do we increment the failure counter.
        const blockReason = executionResult.blockReason || executionResult.error || 'Unknown reason';
        logger.warn(LogCategory.AI_TRADING, `[CCIP-2026-0520A] Execution blocked on ${selectedSymbol} â€” trying next candidate. Reason: ${blockReason}`, {
          symbol: selectedSymbol,
          confidence: decision.confidence,
          action: decision.action,
          reason: blockReason
        });

        continue;
      }

      const selectionSummary = (allEvaluations || [])
        .slice(0, 3)
        .map((e, i) => {
          const score = e.overallScore ?? 0;
          return `${i + 1}. ${e.symbol} (${typeof score === 'number' ? score.toFixed(1) : '0.0'})`;
        })
        .join('\n');

      // Defensive checks for decision object and numeric fields
      const entry = decision?.entry ?? 0;
      const stopLoss = decision?.stopLoss ?? 0;
      const takeProfit = decision?.takeProfit ?? 0;
      const action = decision?.action ?? 'UNKNOWN';
      const decisionReasoning = decision?.reasoning ?? 'No reasoning available';

      const multiTradeMessage = `ðŸŽ¯ Trade Signal: ${selectedSymbol}\n\n` +
        `Direction: ${action}\n` +
        `Entry: ${typeof entry === 'number' ? entry.toFixed(5) : 'N/A'}\n` +
        `SL: ${typeof stopLoss === 'number' ? stopLoss.toFixed(5) : 'N/A'} | TP: ${typeof takeProfit === 'number' ? takeProfit.toFixed(5) : 'N/A'}\n` +
        `ðŸ“Š Expected R:R = ${typeof riskReward === 'number' ? riskReward.toFixed(2) : 'N/A'}:1 ($${typeof expectedProfit === 'number' ? expectedProfit.toFixed(2) : 'N/A'})\n` +
        `Confidence: ${decision?.confidence || 0}%\n\n` +
        `Why ${selectedSymbol}?\n${decisionReasoning}\n\n` +
        `Symbol Rankings:\n${selectionSummary}`;

      await this.sendAIMessage(multiTradeMessage);

      // CRITICAL: Also log notification for multi-trade mode (not just single-trade!)
      await this.logNotification(
        'signal',
        `Trade Executed: ${selectedSymbol} ${action}`,
        multiTradeMessage,
        'urgent',
        {
          trade_id: trade.id,
          symbol: selectedSymbol,
          direction: action,
          entry: entry,
          stop_loss: stopLoss,
          take_profit: takeProfit,
          position_size: trade.positionSize,
          confidence: decision?.confidence || 0,
          risk_reward: riskReward,
          expected_profit: expectedProfit
        }
      );

      } // end for (const winner of selectedWinners)

      // CCIP-2026-0520A: EXECUTION-FAILURE-COUNTER
      // If Alpha found winners but NONE executed successfully across the ENTIRE list,
      // increment failure counter. Only halt after MAX_CONSECUTIVE_EXECUTION_FAILURES
      // full cycles (not on the first failure). This prevents infinite API-cost loops
      // while still allowing the next scan cycle to try fresh market conditions.
      if (!tradeExecuted && selectedWinners.length > 0) {
        this.consecutiveExecutionFailures++;

        if (this.consecutiveExecutionFailures >= this.MAX_CONSECUTIVE_EXECUTION_FAILURES) {
          this.scanCompleteNoTrade = true;
          logger.error(
            LogCategory.AI_TRADING,
            `[CCIP-2026-0520A] SESSION HALTED: ${this.consecutiveExecutionFailures} consecutive full cycles with blocked execution. Stopping scan.`,
            { failureCount: this.consecutiveExecutionFailures, symbols: selectedWinners.map(w => w.symbol) }
          );
          await this.logNotification(
            'alert',
            'Execution Failure â€” Session Halted',
            `Alpha found trades on ${this.consecutiveExecutionFailures} consecutive scan cycles but execution was blocked every time. ` +
            `Session halted to prevent API cost loop. Start a new session when ready.`,
            'critical'
          ).catch(() => {});
        } else {
          logger.warn(
            LogCategory.AI_TRADING,
            `[CCIP-2026-0520A] All ${selectedWinners.length} candidates blocked this cycle (${this.consecutiveExecutionFailures}/${this.MAX_CONSECUTIVE_EXECUTION_FAILURES}). Will retry next scan.`,
            { failureCount: this.consecutiveExecutionFailures, symbols: selectedWinners.map(w => w.symbol) }
          );
        }
      } else if (tradeExecuted) {
        this.consecutiveExecutionFailures = 0;
      }

    } catch (error) {
      console.error('[MULTI-SYMBOL] Error details:', error);
      console.error('[MULTI-SYMBOL] Error stack:', error instanceof Error ? error.stack : 'No stack');

      // âœ… ENHANCED DIAGNOSTICS: Detect common error patterns
      const errorMessage = error instanceof Error ? error.message : String(error);
      const errorStack = error instanceof Error ? error.stack : undefined;

      // Check for specific error patterns
      const isConstraintError = errorMessage.includes('violates check constraint');
      const isReferenceError = errorMessage.includes('is not defined') || errorMessage.includes('Cannot read');
      const isDatabaseError = errorMessage.includes('error code') || errorMessage.includes('PGRST');

      // Build diagnostic context
      const diagnosticContext = {
        errorType: error instanceof Error ? error.constructor.name : 'Unknown',
        errorMessage,
        isConstraintError,
        isReferenceError,
        isDatabaseError,
        symbolsEvaluated: tradeableSnapshots?.length || 0,
        activeSessionId: activeSession,
        timestamp: new Date().toISOString()
      };

      // Log to governance system if critical
      if (isConstraintError || isReferenceError) {
        console.error('[MULTI-SYMBOL] ðŸš¨ CRITICAL ERROR DETECTED - Logging to governance system');
        try {
          const { error: govInsertError } = await supabase.from('ssot_violations').insert({
            violation_type: isConstraintError ? 'database_constraint_violation' : 'javascript_reference_error',
            severity: 'high',
            system_component: 'goal_session_live_engine',
            details: {
              ...diagnosticContext,
              stack: errorStack,
              errorName: error instanceof Error ? error.name : 'UnknownError'
            },
            user_id: config?.userId || null
          });
          if (govInsertError) {
            console.error('[MULTI-SYMBOL] Failed to log to governance:', govInsertError);
          }
        } catch (govError) {
          // Silent fail - don't break on governance logging
        }
      }

      logger.error(LogCategory.AI_TRADING, 'Multi-symbol cycle error', {
        error,
        diagnostics: diagnosticContext
      });

      // Send error notification to user
      await this.sendAIMessage(`âš ï¸ Error during market scan: ${error instanceof Error ? error.message : 'Unknown error'}. Will retry on next cycle.`).catch(e => {
        console.error('[MULTI-SYMBOL] Failed to send error message:', e);
      });
    } finally {
    }
    // NOTE: Parent function manages the lock - do not modify it here
  }

  /**
   * Check if there's an active entry intent being monitored
   * If found, the UnifiedEntryMonitor is handling it via setInterval
   * This method just detects its presence and logs monitoring status
   *
   * @returns EntryIntentData if monitoring in progress, null if should proceed with fresh scan
   */
  private async checkAndHandleActiveEntryIntent(): Promise<EntryIntentData | null> {
    if (!this.activeSession) {
      return null;
    }

    try {
      // Check for active entry intent
      const activeIntent = await getActiveEntryIntent(this.activeSession);

      if (!activeIntent) {
        return null;
      }

      // Calculate time remaining
      const now = new Date();
      const timeoutAt = new Date(activeIntent.timeout_at);
      const secondsRemaining = Math.max(0, Math.floor((timeoutAt.getTime() - now.getTime()) / 1000));
      const createdAt = new Date((activeIntent as any).created_at || now);
      const secondsElapsed = Math.floor((now.getTime() - createdAt.getTime()) / 1000);

      // Log EQS information if available
      const marketContext = activeIntent.market_context as any;
      if (marketContext?.current_eqs !== undefined) {
      }

      logger.info(
        LogCategory.AI_TRADING,
        `[ENTRY_MONITOR] Monitoring ${activeIntent.symbol} ${activeIntent.direction} - ` +
        `${secondsElapsed}s/${activeIntent.max_wait_seconds}s elapsed (${secondsRemaining}s remaining)`
      );

      return activeIntent;
    } catch (error) {
      logger.error(LogCategory.AI_TRADING, '[ENTRY_MONITOR] Error checking active intent:', error);
      console.error('%c[ENTRY_MONITOR] âŒ Error checking intent:', 'color: #f44336; font-weight: bold', error);
      return null;
    }
  }

  /**
   * Main autonomous candle processing logic (Multi-Symbol Mode)
   */
  private async processCandleAutonomous(): Promise<void> {
    let tradeExecuted = false;

    try {
      // ðŸš¨ EMERGENCY DIAGNOSTICS
      if (import.meta.env.DEV) {
      }

      // ðŸ” DEFENSIVE: Log trade array contents for desync detection

      // GOVERNANCE GATE: Check if ANY trade has been executed or closed in this session.
      // If so, scanning is permanently halted. User must start a new session.
      const { count: totalTradesInSession } = await supabase
        .from('goal_session_trades')
        .select('id', { count: 'exact', head: true })
        .eq('goal_session_id', this.activeSession!);

      if (totalTradesInSession && totalTradesInSession > 0) {
        this.tradeExecutedInSession = true;
        logger.info(LogCategory.AI_TRADING, `GOVERNANCE: ${totalTradesInSession} trade(s) found in session - scanning permanently halted. User must start new session.`);
        await this.monitorOpenPositionsOnly();
        return;
      }

      // Sync with database before checking max trades
      const { data: dbPositions, error: dbSyncError } = await supabase
        .from('goal_session_trades')
        .select('id, symbol, direction, entry_price, stop_loss, take_profit, position_size, opened_at, created_at')
        .eq('goal_session_id', this.activeSession!)
        .eq('status', 'open');

      if (!dbSyncError && dbPositions) {
        const dbCount = dbPositions.length;
        const memoryCount = this.openTrades.length;

        // If database has more positions than memory, we have desync!
        if (dbCount > memoryCount) {

          // Reconstruct missing trades
          const memoryTradeIds = new Set(this.openTrades.map(t => t.id));
          const missingPositions = dbPositions.filter(p => !memoryTradeIds.has(p.id));

          for (const pos of missingPositions) {
            this.openTrades.push({
              id: pos.id,
              symbol: pos.symbol,
              direction: pos.direction as 'buy' | 'sell',
              entryPrice: pos.entry_price,
              entryTime: new Date(pos.opened_at || pos.created_at),
              stopLoss: pos.stop_loss,
              takeProfit: pos.take_profit,
              positionSize: pos.position_size,
              outcome: 'open' as const,
              confidence: 0,
              reasoning: 'Resynced from database',
              triggerType: 'resync',
              maxHoldMinutes: 240,
              pnl: 0
            });
          }

        }
      }

      // STOP SCANNING if max trades reached (saves tokens/credits)
      // ðŸš¨ CRITICAL: Always verify with database before scanning (prevents desync bugs)
      // ðŸ”’ USER ISOLATION: Query filters by goal_session_id, which is unique per user
      //    RLS policies ensure users can only see their own session's trades
      // âœ… FIX: Reuse dbPositions array already fetched above (lines 819-823)
      //    The duplicate query with { count: 'exact', head: true } was buggy and always returned 0
      const dbOpenTradeCount = dbPositions ? dbPositions.length : 0;
      const memoryOpenTradeCount = this.openTrades.length;

      // ðŸ” AUDIT: Log user_id for verification that sessions are isolated

      // Use DB count as source of truth (memory can desync)
      if (dbOpenTradeCount >= this.config.maxConcurrentTrades) {
        // CRITICAL: Verify these are actual valid open positions, not stale records
        const validOpenPositions = dbPositions?.filter(p =>
          p.entry_price > 0 &&
          p.stop_loss > 0 &&
          p.take_profit > 0 &&
          p.position_size > 0
        ) || [];

        const validOpenCount = validOpenPositions.length;

        if (validOpenCount === 0 && dbOpenTradeCount > 0) {
        } else if (validOpenCount < this.config.maxConcurrentTrades) {
        } else {
          logger.debug(LogCategory.AI_TRADING, `â¸ï¸ Max trades (${this.config.maxConcurrentTrades}) reached - PAUSING scanning to save credits`);
          // Still monitor open positions but don't scan for new trades
          await this.monitorOpenPositionsOnly();
          return;
        }
      }

      // CCIP-2026-0515C: Drain pending manual scan requests (per-pair scan)
      // Before running the normal scan cycle, check if user manually requested a specific pair
      try {
        const { data: manualRequests } = await supabase
          .from('manual_scan_requests')
          .select('id, symbol')
          .eq('user_id', this.config.userId)
          .eq('session_id', this.activeSession!)
          .eq('status', 'pending')
          .order('requested_at', { ascending: true })
          .limit(3);

        if (manualRequests && manualRequests.length > 0) {
          // Mark as processing
          const requestIds = manualRequests.map(r => r.id);
          await supabase
            .from('manual_scan_requests')
            .update({ status: 'processing' })
            .in('id', requestIds);

          // Determine target symbols: null symbol means "scan all"
          const targetSymbols = manualRequests
            .map(r => r.symbol)
            .filter((s): s is string => s !== null);

          if (targetSymbols.length > 0) {
            logger.info(LogCategory.AI_TRADING, `[Per-Pair Scan] Processing manual scan for: ${targetSymbols.join(', ')}`);
            await this.processMultiSymbolCycle(targetSymbols);
          } else {
            // null symbol = scan all pairs (same as normal cycle)
            const fullWatchlist = this.config.watchlist || getDefaultWatchlist();
            await this.processMultiSymbolCycle(fullWatchlist);
          }

          // Mark completed
          await supabase
            .from('manual_scan_requests')
            .update({ status: 'completed', completed_at: new Date().toISOString() })
            .in('id', requestIds);

          return;
        }
      } catch (manualScanErr) {
        logger.warn(LogCategory.AI_TRADING, '[Per-Pair Scan] Error draining manual requests', { error: manualScanErr });
      }

      const watchlist = this.config.watchlist || getDefaultWatchlist();
      const useMultiSymbolMode = watchlist.length > 1;

      if (useMultiSymbolMode) {
        // Double-check before expensive multi-symbol scan (use DB count as already verified above)
        if (dbOpenTradeCount >= this.config.maxConcurrentTrades) {
          logger.debug(LogCategory.AI_TRADING, 'Max trades reached, monitoring only');
          return;
        }
        logger.debug(LogCategory.AI_TRADING, `ðŸ” Evaluating ${watchlist.length} symbols...`);
        await this.processMultiSymbolCycle(watchlist);
        return;
      }

      const symbol = this.config.symbol || watchlist[0];
      const dbTimeframe = normalizeTimeframeToDb(this.config.timeframe);
      logger.debug(LogCategory.AI_TRADING, `Querying candles: ${symbol} ${this.config.timeframe} -> ${dbTimeframe}`);

      // ðŸ” SINGLE-SYMBOL MODE: Check max trades BEFORE expensive operations
      // Uses same DB count as multi-symbol mode for consistency
      if (dbOpenTradeCount >= this.config.maxConcurrentTrades) {
        logger.debug(LogCategory.AI_TRADING, `â¸ï¸ Max trades (${this.config.maxConcurrentTrades}) reached - PAUSING scanning to save credits`);
        // Still monitor open positions but don't scan for new trades
        await this.monitorOpenPositionsOnly();
        return;
      }

      // âœ… PHASE 2: Use MarketDataService as SSOT
      const marketDataService = MarketDataService.getInstance();
      const candles = await marketDataService.getCandles(symbol, dbTimeframe, 300);

      if (!candles || candles.length < 50) {
        return;
      }

      const sortedCandles = candles.reverse();
      const latestCandle = sortedCandles[sortedCandles.length - 1];

      if (this.lastProcessedCandleTime &&
          new Date(latestCandle.open_time).getTime() <= this.lastProcessedCandleTime.getTime()) {
        return;
      }

      this.lastProcessedCandleTime = new Date(latestCandle.open_time);
      localSessionMemory.recordCandleProcessed(`live-${this.activeSession}`);
      this.scanCount++;

      // Update open trades and check for closures
      // ðŸ›¡ï¸ CRITICAL: Log current price vs SL/TP before updating
      for (const trade of this.openTrades) {
        if (trade.outcome === 'open') {
          const currentPrice = latestCandle.close;
          const isBuy = trade.direction === 'buy';

          // Check if SL or TP hit
          const slHit = isBuy ? currentPrice <= trade.stopLoss : currentPrice >= trade.stopLoss;
          const tpHit = isBuy ? currentPrice >= trade.takeProfit : currentPrice <= trade.takeProfit;

          if (slHit) {
          }
          if (tpHit) {
          }
        }
      }

      this.openTrades = eventBasedLLMEngine.updateOpenTrades(this.openTrades, latestCandle);

      // Check for mid-trade triggers and evaluate with LLM if needed
      for (const trade of this.openTrades) {
        if (trade.outcome === 'open') {
          await this.checkMidTradeTriggers(trade, sortedCandles, latestCandle);
        }
      }

      // Send monitoring updates for open positions (every minute)
      if (this.openTrades.length > 0 && Date.now() - this.lastAIUpdateTime > 60000) {
        await this.sendTradeMonitoringUpdate(latestCandle);
        this.lastAIUpdateTime = Date.now();
      }

      const closedTrades = this.openTrades.filter(t => t.outcome !== 'open');
      for (const trade of closedTrades) {
        await this.handleTradeClosure(trade);
      }
      this.openTrades = this.openTrades.filter(t => t.outcome === 'open');

      const currentBalance = this.calculateCurrentBalance();
      const maxLossAmount = -(this.config.initialBalance * (this.MAX_DAILY_LOSS_PERCENT / 100));
      if (currentBalance <= this.config.initialBalance + maxLossAmount) {
        await this.stopSession();
        return;
      }

      const { data: goalSession, error: goalSessionError } = await supabase
        .from('goal_sessions')
        .select('*')
        .eq('id', this.activeSession)
        .single();

      if (goalSessionError || !goalSession) {
        logger.error(LogCategory.AI_TRADING, '[Autonomous Engine] Failed to load goal session â€” blocking all trade execution', {
          error: goalSessionError,
          sessionId: this.activeSession,
        });
        return;
      }

      if (!goalSession.target_value || !Number.isFinite(goalSession.target_value) || goalSession.target_value <= 0) {
        logger.error(LogCategory.AI_TRADING, '[Autonomous Engine] Goal session has no valid target_value â€” blocking trade execution', {
          sessionId: this.activeSession,
          targetValue: goalSession.target_value,
        });
        return;
      }

      const goalContext = goalSession ? {
        goalSessionId: this.activeSession,
        targetValue: goalSession.target_value,
        currentProgress: goalSession.current_progress || 0,
        progressPercentage: goalSession.progress_percentage || 0,
        timeframe: goalSession.timeframe,
        riskMode: goalSession.risk_mode,
        tradeStyle: goalSession.trade_style,
        tradesRemaining: this.config.maxConcurrentTrades - this.openTrades.length
      } : undefined;

      // ====================================================================
      // AUTONOMOUS PIPNOSIS ALPHA BRAIN
      // Let AI analyze market independently and make intelligent decisions
      // ====================================================================

      logger.debug(LogCategory.AI_TRADING, `ðŸ§  Analyzing ${this.config.symbol}...`);
      logger.debug(LogCategory.AI_TRADING, `Open trades: ${this.openTrades.length}/${this.config.maxConcurrentTrades}`);

      const engineConfig: EventBasedEngineConfig = {
        symbol: this.config.symbol,
        timeframe: this.config.timeframe,
        useLLM: this.config.useLLM,
        riskMode: this.config.riskMode,
        maxConcurrentTrades: this.config.maxConcurrentTrades,
        initialBalance: this.config.initialBalance,
        tradeStyle: this.config.tradeStyle,
        goalContext
      };

      const result = await eventBasedLLMEngine.processCandle(
        sortedCandles,
        engineConfig,
        this.openTrades
      );

      // Show AI thought process
      if (result.llmCalled) {
        logger.debug(LogCategory.AI_TRADING, 'âœ… LLM called - strategy planned or trade analyzed');
        localSessionMemory.recordLLMCall(`live-${this.activeSession}`, 0, {});
      }

      if (result.trigger) {
        logger.debug(LogCategory.AI_TRADING, `âœ… Conditions met: ${result.trigger.type} (${result.trigger.confidence}% confidence)`);
        localSessionMemory.recordTrigger(`live-${this.activeSession}`, result.trigger);
        logger.debug(LogCategory.AI_TRADING, `Trigger detected: ${result.trigger.type} (${result.trigger.confidence}%)`);
        await this.sendTriggerDetectedMessage(result.trigger, latestCandle);
      } else {
        logger.debug(LogCategory.AI_TRADING, 'Monitoring conditions... waiting for setup');
      }

      if (result.trade) {
        logger.debug(LogCategory.AI_TRADING, `ðŸŽ¯ Trade decision: ${result.trade.direction} @ ${result.trade.entryPrice}`);
        logger.debug(LogCategory.AI_TRADING, `SL: ${result.trade.stopLoss} | TP: ${result.trade.takeProfit} | R:R 1:${((result.trade.takeProfit - result.trade.entryPrice) / (result.trade.entryPrice - result.trade.stopLoss)).toFixed(2)}`);

        tradeExecuted = await this.handleNewTradeSignal(result.trade, goalSession, sortedCandles);

        if (tradeExecuted) {
        } else {
        }
      }

      if (!result.trade && !result.trigger && this.openTrades.length === 0) {
        // ENTRY-MONITOR-GUARD: Don't fire no-trade event if entry monitor is active.
        if (this.hasActiveEntryIntent) {
          logger.info(
            LogCategory.AI_TRADING,
            `[Entry Monitor] Single-symbol scan found no immediate setup for ${symbol}, but active entry intent exists â€” suppressing NO_TRADE event.`
          );
          return;
        }
        logger.info(LogCategory.AI_TRADING, `Single-symbol scan complete for ${symbol} - no qualifying trade found. Showing no-trade dialog.`);
        await this.sendAIMessage(`Scanned ${symbol} - no qualifying trade setup found in current market conditions. Try again in 15 minutes or choose a different trade style.`);
        this.emitNoTradeEvent();
        return;
      }

      if (this.openTrades.length === 0) {
        await this.sendAIThinkingUpdate(latestCandle, sortedCandles, result);
      }

      // CCIP-2026-0511G: Do not write next_scan_time when session is parked
      // in awaiting_user_rescan. User-driven rescan governance forbids the
      // engine from auto-scheduling any future scan.
      await supabase
        .from('goal_sessions')
        .update({
          last_scan_time: new Date().toISOString(),
          next_scan_time: new Date(Date.now() + this.POLLING_INTERVAL_MS).toISOString(),
          client_last_seen: new Date().toISOString()
        })
        .eq('id', this.activeSession)
        .neq('status', 'awaiting_user_rescan');

    } catch (error) {
      console.error('[Goal Live Engine] Autonomous processing error:', error);
      logger.error(LogCategory.AI_TRADING, 'Autonomous processing error', { error });
      throw error; // Re-throw to be caught by outer handler
    }
  }

  /**
   * Handle new trade signal â€” single-symbol execution path (eventBasedLLMEngine).
   *
   * ARCHITECTURE NOTE â€” TWO EXECUTION PATHS:
   *   Path 1 (multi-symbol, watchlist.length > 1):
   *     processMultiSymbolCycle() â†’ alphaOmegaOrchestrator â†’ AlphaDecision â†’ alphaTradeExecutor
   *   Path 2 (single-symbol, watchlist.length === 1) â€” THIS METHOD:
   *     processCandleAutonomous() â†’ eventBasedLLMEngine â†’ SimulatedTrade â†’ alphaTradeExecutor
   *
   *   The two paths are MUTUALLY EXCLUSIVE. Both converge at alphaTradeExecutor.execute().
   *   Shared behaviour (entry monitor gate, post-execution registration) is handled by
   *   resolveExecutionMode() and registerExecutedTrade() to ensure identical governance
   *   in both paths. Neither path may implement its own independent gate logic.
   *
   * SSOT Authorities:
   *   - resolveExecutionMode() â€” sole authority for IMMEDIATE vs MONITORED decision
   *   - registerExecutedTrade() â€” sole authority for setting tradeExecutedInSession
   *   - alphaTradeExecutor.execute() â€” sole authority for trade creation
   *
   * @param trade       - SimulatedTrade from eventBasedLLMEngine
   * @param goalSession - goal_sessions record for context
   * @param candles     - Historical candles (reserved for future enrichment)
   * @returns true if an immediate trade was executed, false otherwise
   */
  private async handleNewTradeSignal(
    trade: SimulatedTrade,
    goalSession: any,
    candles: any[]
  ): Promise<boolean> {
    try {
      logger.info(
        LogCategory.AI_TRADING,
        '[Trade Execution] Path 2 (single-symbol): routing through alphaTradeExecutor',
        {
          symbol: trade.symbol,
          direction: trade.direction,
          confidence: trade.confidence,
          entryPrice: trade.entryPrice,
          source: 'eventBasedLLMEngine',
          executionAuthority: 'alphaTradeExecutor'
        }
      );

      // âœ… GOVERNANCE: Ensure we have valid session record before any work
      if (!goalSession || !this.activeSession || !this.config) {
        logger.error(
          LogCategory.AI_TRADING,
          '[Trade Execution] BLOCKED: Invalid session context',
          {
            symbol: trade.symbol,
            hasGoalSession: !!goalSession,
            hasActiveSession: !!this.activeSession,
            severity: 'CRITICAL'
          }
        );
        return false;
      }

      // âœ… SSOT: Build AlphaDecision from SimulatedTrade.
      // Adapts autonomous engine output to the unified execution contract.
      const alphaDecision = {
        action: (trade.direction === 'buy' ? 'BUY' : 'SELL') as 'BUY' | 'SELL',
        decision: (trade.direction === 'buy' ? 'BUY' : 'SELL') as 'BUY' | 'SELL',
        entry: trade.entryPrice,
        stopLoss: trade.stopLoss,
        takeProfit: trade.takeProfit,
        tp2Price: trade.takeProfit,
        confidence: trade.confidence,
        reasoning: trade.reasoning,
        omega_summary: `Autonomous: ${trade.triggerType} (${trade.confidence}% confidence)`,
        symbol: trade.symbol,
        timestamp: new Date(),
        regime_advisory: trade.regimeSnapshot,
        adversarial_advisory: trade.adversarialSignal
      };

      // âœ… SSOT: createTradeContext accepts only symbol â€” no extra args
      const tradeContextResult = createTradeContext(trade.symbol);
      if (!tradeContextResult.success || !tradeContextResult.context) {
        logger.error(
          LogCategory.AI_TRADING,
          `[SSOT] Failed to create TradeContext for ${trade.symbol}: ${tradeContextResult.error}`
        );
        return false;
      }
      const tradeContext = tradeContextResult.context;

      // âœ… ENTRY MONITOR GATE: Delegate to resolveExecutionMode() â€” the SSOT gate authority.
      // Checks all four wait variants and the user toggle. Identical to Path 1.
      const { executionMode, entryMonitorGateActive, monitorRequiredDetails: monitorRequiredDetailsPath2 } = await this.resolveExecutionMode(
        { ...alphaDecision, symbol: trade.symbol },
        this.config.userId,
        this.activeSession
      );

      // CCIP-2026-0429A: Alpha found a deferred setup but the user's monitor is off.
      if (executionMode === 'MONITOR_REQUIRED' && monitorRequiredDetailsPath2) {
        logger.info(
          LogCategory.AI_TRADING,
          `[CCIP-2026-0429A] MONITOR_REQUIRED â€” Alpha found ${monitorRequiredDetailsPath2.action} on ${trade.symbol}, monitor off.`,
          { symbol: trade.symbol }
        );
        await this.writeMonitorRequiredRecord(
          monitorRequiredDetailsPath2,
          this.activeSession,
          this.config.userId,
          monitorRequiredDetailsPath2.waitReasoning
        );
        return false; // No trade executed
      }

      logger.info(
        LogCategory.AI_TRADING,
        `[Trade Execution] Alpha entry_mode="${alphaDecision.entry_mode ?? 'unset'}" -> mode=${executionMode} (gate=${entryMonitorGateActive})`,
        { symbol: trade.symbol, alphaEntryMode: alphaDecision.entry_mode, executionMode, entryMonitorGateActive }
      );

      const executionResult = await alphaTradeExecutor.execute({
        decision: alphaDecision,
        tradeContext,
        userId: this.config.userId,
        sessionId: this.activeSession,
        session: goalSession,
        mode: executionMode,
        snapshotTimestamp: new Date(),
        regimeSnapshot: trade.regimeSnapshot,
        adversarialState: trade.adversarialSignal
      });

      if (executionResult.success) {
        if (executionResult.isMonitoring) {
          // Entry intent created â€” trade is pending zone confirmation.
          // The autonomous-entry-monitor will execute when conditions are met.
          logger.info(
            LogCategory.AI_TRADING,
            `[Entry Monitor] Intent created for ${trade.symbol} â€” waiting for zone entry (mode=${alphaDecision.entry_mode})`,
            { symbol: trade.symbol, entryMonitorGateActive }
          );
          return false; // No immediate trade executed
        }

        logger.info(
          LogCategory.AI_TRADING,
          '[Trade Execution] âœ… SUCCESS â€” Trade created via alphaTradeExecutor',
          {
            tradeId: executionResult.tradeId,
            symbol: trade.symbol,
            direction: trade.direction,
            entryPrice: trade.entryPrice,
            stopLoss: trade.stopLoss,
            takeProfit: trade.takeProfit,
            confidence: trade.confidence
          }
        );

        // âœ… SSOT: registerExecutedTrade() sets tradeExecutedInSession=true and
        // pushes to openTrades. Using the shared helper ensures identical governance
        // to Path 1. The old code omitted tradeExecutedInSession, breaking single-trade
        // mode governance in single-symbol sessions.
        const dbTradeRecord: SimulatedTrade = {
          ...trade,
          id: executionResult.tradeId || trade.id,
          outcome: 'open'
        };
        this.registerExecutedTrade(dbTradeRecord);

        return true;
      } else {
        logger.warn(
          LogCategory.AI_TRADING,
          '[Trade Execution] âŒ REJECTED â€” Validation failed',
          {
            symbol: trade.symbol,
            direction: trade.direction,
            confidence: trade.confidence,
            blockReason: executionResult.blockReason,
            error: executionResult.error,
            confidence: `${trade.confidence}% (no threshold gate â€” Alpha sovereignty)`
          }
        );

        return false;
      }
    } catch (error) {
      logger.error(
        LogCategory.AI_TRADING,
        '[Trade Execution] CRITICAL ERROR â€” Execution fault',
        {
          symbol: trade.symbol,
          direction: trade.direction,
          confidence: trade.confidence,
          error,
          source: 'handleNewTradeSignal'
        }
      );

      return false;
    }
  }

  // ============================================================================
  // SSOT SHARED HELPERS â€” consumed by BOTH execution paths
  //
  // ARCHITECTURE:
  //   Path 1 (multi-symbol)  â†’ processMultiSymbolCycle() â†’ alphaTradeExecutor
  //   Path 2 (single-symbol) â†’ handleNewTradeSignal()    â†’ alphaTradeExecutor
  //
  //   Both paths are mutually exclusive (watchlist.length > 1 vs === 1).
  //   Both converge at alphaTradeExecutor.execute().
  //   The helpers below are the SINGLE authoritative implementation of the
  //   logic that must behave identically across both paths.
  // ============================================================================

  /**
   * Shared Entry Monitor Gate â€” SSOT for execution mode resolution.
   *
   * Determines whether Alpha's trade should execute IMMEDIATELY or be routed
   * to MONITORED (entry intent) mode.  Reads the user's
   * entry_price_monitor_enabled toggle once and checks all three wait variants
   * that Alpha may signal (canonical EntryMode values from alpha-identity.ts):
   *   - wait_condition present
   *   - entry_mode === 'wait_pullback'
   *   - entry_mode === 'push_confirmation'
   *
   * CCIP: This function is the ONLY place that reads user_monitor_preferences.
   * Neither processMultiSymbolCycle nor handleNewTradeSignal may perform their
   * own independent gate checks.
   *
   * CCIP-2026-0319A (Fix 4): Belt-and-suspenders â€” NO_TRADE decisions are always
   * returned as IMMEDIATE regardless of any wait fields that may be present.
   * The parser (coordinator-alpha.ts) strips these fields at parse time, but this
   * guard ensures the engine can never activate the entry monitor for a NO_TRADE
   * even if upstream data is incorrect.
   *
   * @param alphaDecision - AlphaDecision returned by any execution path
   * @param userId        - User to query preferences for
   * @param sessionId     - Active goal session (for audit logging)
   * @returns object with executionMode and entryMonitorGateActive flag
   */
  private async resolveExecutionMode(
    alphaDecision: { action?: string; entry_mode?: string; wait_condition?: unknown; symbol?: string; confidence_tier?: string; reasoning?: unknown },
    userId: string,
    sessionId: string
  ) {
    return resolveExecutionMode(alphaDecision, userId, sessionId);
  }

  // CCIP-2026-0429A: Write a MONITOR_REQUIRED record to alpha_decisions so AlphaScanningFeed
  // can render it as an upgrade prompt card. Non-blocking â€” audit only.
  private async writeMonitorRequiredRecord(
    details: MonitorRequiredDetails,
    sessionId: string,
    userId: string,
    waitReasoning: string
  ): Promise<void> {
    try {
      await supabase.from('alpha_decisions').insert({
        user_id: userId,
        session_id: sessionId,
        symbol: details.symbol,
        action: 'MONITOR_REQUIRED',
        confidence: null,
        reasoning: `Alpha identified a ${details.action} opportunity on ${details.symbol} (${details.confidenceTier}) requiring a deferred entry. ${details.waitReasoning}`,
        decision_origin: 'ALPHA_WANTS_WAIT_MONITOR_REQUIRED',
        trade_executed: false,
        safety_blocked: false,
        answer_sheet: {
          monitor_required_action: details.action,
          monitor_required_confidence: details.confidenceTier,
          monitor_required_zone_min: details.zoneMin ?? null,
          monitor_required_zone_max: details.zoneMax ?? null,
          monitor_required_reasoning: waitReasoning,
        },
      });
    } catch (err) {
      logger.warn(LogCategory.AI_TRADING, '[CCIP-2026-0429A] Failed to write MONITOR_REQUIRED record (non-blocking)', { err });
    }
  }

  /**
   * Shared Post-Execution Trade Registration â€” SSOT for recording a successfully
   * executed (IMMEDIATE) trade in engine memory and session governance flags.
   *
   * GOVERNANCE:
   *   - this.tradeExecutedInSession MUST be set true after every immediate execution.
   *     In single-trade mode this halts further scanning. Omitting this flag (as
   *     the old Path 2 did) silently bypasses the session governance contract.
   *   - this.openTrades.push() records the trade for in-memory position monitoring.
   *
   * Called by both processMultiSymbolCycle and handleNewTradeSignal after a
   * successful IMMEDIATE alphaTradeExecutor.execute() result.
   *
   * @param tradeRecord - SimulatedTrade to register (with DB-assigned id applied)
   */
  private registerExecutedTrade(tradeRecord: SimulatedTrade): void {
    this.tradeExecutedInSession = true;
    this.openTrades.push(tradeRecord);
    logger.info(
      LogCategory.AI_TRADING,
      `GOVERNANCE: tradeExecutedInSession=true â€” trade ${tradeRecord.id} registered (open: ${this.openTrades.length})`
    );
  }

  /**
   * Check if we should pause scanning after trade execution for user review
   * Only applies when multi_trade_enabled = false (single-trade default mode)
   */
  private async checkAndPauseForReview(tradeId: string, trade: SimulatedTrade): Promise<void> {
    if (!this.activeSession || !this.config) {
      return;
    }

    try {

      // Get current session settings
      const { data: session, error } = await supabase
        .from('goal_sessions')
        .select('multi_trade_enabled, trades_in_session, target_value, current_progress')
        .eq('id', this.activeSession)
        .single();

      if (error) {
        return;
      }

      if (!session) {
        return;
      }

      // If multi-trade mode enabled, don't pause
      if (session.multi_trade_enabled) {
        logger.info(LogCategory.AI_TRADING, 'Multi-trade mode enabled - continuing to scan');
        return;
      }

      // PAUSE SCANNING - User must review and approve continuation
      logger.info(LogCategory.AI_TRADING, 'ðŸ›‘ Single-trade mode: Pausing for user review');

      // Generate AI continuation prompt
      // Removed continuation prompt system (2026-01-30) - no longer pauses for user confirmation
      // Update trade counter only
      await supabase
        .from('goal_sessions')
        .update({
          last_trade_id: tradeId,
          trades_in_session: (session.trades_in_session || 0) + 1
        })
        .eq('id', this.activeSession);

    } catch (error) {
      console.error('[Goal Live Engine] Error checking pause for review:', error);
    }
  }

  /**
   * Generate AI continuation prompt after trade execution
   * Provides context and asks user whether to continue scanning
   */
  private async generateContinuationPrompt(trade: SimulatedTrade, session: any): Promise<string> {
    const tradesCompleted = (session.trades_in_session || 0) + 1;
    const currentProgress = session.current_progress || 0;
    const targetValue = session.target_value || 0;
    const progressPercent = targetValue > 0 ? (currentProgress / targetValue) * 100 : 0;

    const prompt = `
ðŸŽ¯ Trade #${tradesCompleted} Executed!

ðŸ“Š Session Progress:
â€¢ Current: $${currentProgress.toFixed(2)} / $${targetValue.toFixed(2)} (${progressPercent.toFixed(1)}%)
â€¢ Trades Completed: ${tradesCompleted}

ðŸ’­ This trade is now live and I'll monitor it until it hits TP or SL.

ðŸ¤” What would you like to do next?

**Continue Scanning** - I'll look for another high-quality setup while this trade runs
**Wait & Watch** - Stop scanning and just monitor this position
**Stop Session** - Close everything and end this goal session

Your decision keeps you in control of your risk and prevents runaway trading.
    `.trim();

    return prompt;
  }

  /**
   * Handle user's continuation response
   * Called when user decides to continue or stop after a trade closes
   */
  async handleUserContinuationResponse(
    response: 'continue' | 'stop'
  ): Promise<{ success: boolean; message: string }> {
    if (!this.activeSession || !this.config) {
      return {
        success: false,
        message: 'No active session'
      };
    }

    try {
      switch (response) {
        case 'continue': {
          const { goalSessionStateMachine: sm } = await import('./coordinators/goal-session-state-machine');
          await sm.transition(this.activeSession!, 'scanning', {
            reason: 'User chose to continue - resuming scan',
            triggeredBy: 'goal-session-live-engine',
          });

          logger.info(LogCategory.AI_TRADING, 'âœ… User chose to continue - resuming scan');

          try {
            await SystemTableRPCWrapper.createGoalAIConversation(
              this.config.userId,
              this.activeSession!,
              'ai',
              'âœ… Resuming scan for next opportunity... I\'ll monitor your open position and look for another high-quality setup.',
              0,
              'gpt-4',
              { sentiment: 'encouraging' }
            );
          } catch (error) {
            console.error('[Goal Live Engine] Failed to log continuation response:', error);
          }

          return {
            success: true,
            message: 'Scanning resumed'
          };
        }

        case 'stop':
          // Stop entire session
          await this.stopSession();

          logger.info(LogCategory.AI_TRADING, 'ðŸ›‘ User chose to stop - ending session');

          return {
            success: true,
            message: 'Session stopped'
          };

        default:
          return {
            success: false,
            message: 'Invalid response'
          };
      }
    } catch (error) {
      console.error('[Goal Live Engine] Error handling continuation response:', error);
      return {
        success: false,
        message: `Error: ${(error as Error).message}`
      };
    }
  }

  /**
   * Handle trade closure
   */
  private async handleTradeClosure(trade: SimulatedTrade): Promise<void> {
    if (!this.activeSession) {
      return;
    }

    /**
     * SSOT ENFORCEMENT: PNL calculation handled by RPC
     *
     * REMOVED: Client-side PNL recalculation logic (2026-02-11)
     * The close_goal_session_trade RPC is the SINGLE SOURCE OF TRUTH for PNL.
     * It uses calculate_pnl_universal() which is the canonical formula.
     *
     * Previous bug: Client calculated PNL here, which could differ from server.
     * This caused 10,000x errors and balance discrepancies.
     *
     * Trade object PNL is only used for display purposes below.
     * The authoritative PNL comes from the RPC response.
     */
    const finalPnL = trade.pnl;

    // ðŸ” USER ISOLATION AUDIT: Log user_id to verify trades are per-user
    logger.info(LogCategory.AI_TRADING,
      `Trade closing: ${trade.outcome.toUpperCase()} - Estimated PNL: $${finalPnL.toFixed(2)} | ` +
      `User: ${this.config.userId.substring(0, 8)} | Session: ${this.activeSession.substring(0, 8)}`
    );

    // CRITICAL: Update trader score via autonomous brain
    await eventBasedLLMEngine.onTradeClose(trade);

    // Clear mid-trade triggers for this trade
    midTradeTriggerDetector.clearTriggers(trade.id);

    localSessionMemory.recordTradeClosure(`live-${this.activeSession}`, trade);

    /**
     * SSOT ENFORCEMENT: Use close_goal_session_trade RPC
     *
     * CRITICAL FIX (2026-02-11): Previously used direct database UPDATE
     * This caused multiple bugs:
     * 1. Balance was NOT updated (user lost profit)
     * 2. PNL calculation was incorrect (10,000x error)
     * 3. No trade_closure_events created (missing audit trail)
     * 4. Violated SSOT principle (multiple closure paths)
     *
     * The RPC ensures:
     * - Correct PNL calculation via calculate_pnl_universal()
     * - Atomic balance update
     * - Trade closure event creation
     * - CCIP governance tracking
     * - Single source of truth
     */
    const { data: closureResult, error } = await supabase.rpc('close_goal_session_trade', {
      p_trade_id: trade.id,
      p_close_price: trade.exitPrice!,
      p_close_reason: trade.outcome === 'win' ? 'take_profit' : 'stop_loss',
      p_goal_session_id: this.activeSession,
      p_force_close: false,
      p_closed_at: trade.exitTime?.toISOString() || new Date().toISOString()
    });

    if (error) {
      logger.error(LogCategory.AI_TRADING, 'Trade closure RPC failed', {
        tradeId: trade.id,
        error: error.message
      });

      // Log governance violation
    } else {
      logger.info(LogCategory.AI_TRADING,
        `âœ… Trade closed via SSOT RPC | PNL: $${closureResult.profit_loss} | Balance: $${closureResult.balance_after}`
      );
    }

    // CRITICAL FIX: Write journal entry for this trade closure
    try {
      await postTradeAnalyzer.analyzeClosedTrade({
        id: trade.id,
        userId: this.config!.userId,
        symbol: trade.symbol,
        direction: trade.direction,
        entryPrice: trade.entryPrice,
        exitPrice: trade.exitPrice!,
        stopLoss: trade.stopLoss,
        takeProfit: trade.takeProfit,
        pnl: finalPnL,
        entryTime: trade.entryTime,
        exitTime: trade.exitTime!
      });
      logger.info(LogCategory.AI_TRADING, `âœ… Journal entry created for trade ${trade.id}`);
    } catch (journalError) {
      console.error('[Goal Live Engine] Failed to create journal entry:', journalError);
      logger.error(LogCategory.AI_TRADING, 'Journal entry creation failed', { journalError });
    }

    // Calculate trade duration
    const tradeDuration = Math.floor((trade.exitTime!.getTime() - trade.entryTime.getTime()) / 60000);
    const durationText = tradeDuration < 60
      ? `${tradeDuration}m`
      : `${Math.floor(tradeDuration / 60)}h ${tradeDuration % 60}m`;

    // Calculate pips using symbol-specific pip value
    const pipInfo = getCurrencyPipInfo(trade.symbol);
    const isLong = trade.direction === 'buy';
    const priceDiff = isLong
      ? (trade.exitPrice! - trade.entryPrice)
      : (trade.entryPrice - trade.exitPrice!);
    const pips = priceDiff / pipInfo.pipValue;
    const pointsLabel = pipInfo.symbolType === 'index' ? 'points' : 'pips';

    // Determine exit reason and emoji
    const isWin = trade.outcome === 'win';
    const emoji = isWin ? 'âœ…' : 'âŒ';
    const exitReason = trade.exitReason || (isWin ? 'Take profit hit' : 'Stop loss hit');

    // Send trade closure message with proper decimal formatting
    const closureMessage = `${emoji} Trade Closed: ${trade.symbol} ${trade.direction.toUpperCase()}\n` +
      `ðŸ“Š Exit: ${formatCurrencyPrice(trade.symbol, trade.exitPrice!)} | Reason: ${exitReason}\n` +
      `â±ï¸ Duration: ${durationText}\n` +
      `ðŸ’° P&L: ${finalPnL >= 0 ? '+' : ''}$${finalPnL.toFixed(2)} (${pips >= 0 ? '+' : ''}${pips.toFixed(1)} ${pointsLabel})`;

    try {
      await SystemTableRPCWrapper.createGoalAIConversation(
        this.config!.userId,
        this.activeSession!,
        'ai',
        closureMessage,
        0,
        'gpt-4',
        {
          context: {
            trade_id: trade.id,
            outcome: trade.outcome,
            duration_minutes: tradeDuration,
            entry_price: trade.entryPrice,
            exit_price: trade.exitPrice,
            pnl: finalPnL,
            pips,
            duration: durationText,
            exit_reason: exitReason
          },
          sentiment: isWin ? 'encouraging' : 'educational'
        }
      );

      // Log notification for audit trail
      await this.logNotification(
        trade.outcome === 'win' ? 'completion' : 'alert',
        `Trade Closed: ${isWin ? 'WIN' : 'LOSS'}`,
        closureMessage,
        trade.outcome === 'loss' ? 'urgent' : 'medium',
        {
          trade_id: trade.id,
          symbol: trade.symbol,
          direction: trade.direction,
          outcome: trade.outcome,
          entry_price: trade.entryPrice,
          exit_price: trade.exitPrice,
          pnl: trade.pnl,
          pips,
          duration_minutes: tradeDuration,
          exit_reason: exitReason
        }
      );
    } catch (error) {
      console.error('[Goal Live Engine] Failed to log trade closure conversation:', error);
    }

    // Get session stats and send post-trade analysis
    const stats = localSessionMemory.getSessionStatistics(`live-${this.activeSession}`);
    if (stats) {
      // Get fresh goal session data for progress calculation
      const { data: goalSessionData } = await supabase
        .from('goal_sessions')
        .select('target_value')
        .eq('id', this.activeSession)
        .single();

      const targetValue = goalSessionData?.target_value || this.config!.initialBalance;

      // Update progress in database
      await supabase
        .from('goal_sessions')
        .update({
          current_progress: stats.totalPnL,
          progress_percentage: (stats.totalPnL / targetValue) * 100
        })
        .eq('id', this.activeSession);

      // Get intelligent post-trade analysis from LLM
      const llmAnalysis = await this.generatePostTradeAnalysis(trade, stats);

      const progressMessage = `\\nðŸŽ¯ Goal Progress: ${stats.totalPnL >= 0 ? '+' : ''}$${stats.totalPnL.toFixed(2)} / $${targetValue.toFixed(2)} target (${((stats.totalPnL / targetValue) * 100).toFixed(1)}%)\\n` +
        `ðŸ“Š Session Stats: ${stats.totalTrades} trades | ${stats.winningTrades} wins | ${((stats.winningTrades / stats.totalTrades) * 100).toFixed(0)}% win rate`;

      try {
        await SystemTableRPCWrapper.createGoalAIConversation(
          this.config!.userId,
          this.activeSession!,
          'ai',
          llmAnalysis + progressMessage,
          0,
          'gpt-4',
          {
            context: {
              stats,
              trade_id: trade.id,
              llm_analysis: true,
              total_pnl: stats.totalPnL,
              win_rate: (stats.winningTrades / stats.totalTrades) * 100,
              total_trades: stats.totalTrades
            },
            sentiment: 'neutral'
          }
        );
      } catch (error) {
        console.error('[Goal Live Engine] Failed to log post-trade analysis conversation:', error);
      }
    }

    // Update goal progress after trade closure
    await this.updateGoalProgress();

    // CRITICAL: Check if we should show continuation dialog (single-trade mode only)
    await this.checkContinuationAfterTradeClose(trade);
  }

  /**
   * CCIP-2026-0528C: Check session state after trade closes.
   *
   * Multi-trade mode: each trade runs independently to its own TP/SL.
   * Session stops ONLY when ALL trades have resolved (no open trades remain).
   *
   * Single-trade mode: session stops after trade closure (legacy behavior).
   */
  private async checkContinuationAfterTradeClose(trade: SimulatedTrade): Promise<void> {
    try {
      const { data: session, error: sessionError } = await supabase
        .from('goal_sessions')
        .select('multi_trade_enabled, current_progress, target_value, trades_in_session')
        .eq('id', this.activeSession)
        .single();

      if (sessionError || !session) {
        logger.error(LogCategory.AI_TRADING, 'Failed to fetch session for continuation check', { sessionError });
        return;
      }

      const isMultiTrade = session.multi_trade_enabled === true;
      const currentProgress = session.current_progress || 0;
      const isWin = trade.outcome === 'win';
      const outcome = isWin ? 'WIN' : 'LOSS';
      const emoji = isWin ? '+' : '-';

      if (isMultiTrade) {
        // CCIP-2026-0528C: Multi-trade mode â€” each trade runs independently.
        // Check if ANY other trades are still open in this session.
        const { data: openTrades } = await supabase
          .from('goal_session_trades')
          .select('id')
          .eq('goal_session_id', this.activeSession)
          .eq('status', 'open');

        const remainingOpenTrades = openTrades?.length || 0;

        if (remainingOpenTrades > 0) {
          // Other trades still running â€” do NOT stop the session.
          logger.info(LogCategory.AI_TRADING, `Trade closed (${outcome}). ${remainingOpenTrades} trade(s) still open â€” session continues.`);

          await this.sendAIMessage(
            `${emoji === '+' ? 'âœ…' : 'âŒ'} Trade closed: ${trade.symbol} ${trade.direction?.toUpperCase() || ''}\n\n` +
            `P&L: ${trade.pnl >= 0 ? '+' : ''}$${trade.pnl.toFixed(2)}\n` +
            `Session P&L: $${currentProgress.toFixed(2)}\n` +
            `${remainingOpenTrades} trade${remainingOpenTrades > 1 ? 's' : ''} still running to their own TP/SL.`
          );
          return;
        }

        // All trades resolved â€” session complete.
        logger.info(LogCategory.AI_TRADING, `All trades resolved. Session complete. Final P&L: $${currentProgress.toFixed(2)}`);

        const stats = localSessionMemory.getSessionStatistics(`live-${this.activeSession}`);
        const duration = stats ? Math.floor((Date.now() - Date.parse(stats.startTime)) / 60000) : 0;
        const durationText = duration < 60
          ? `${duration} minutes`
          : `${Math.floor(duration / 60)}h ${duration % 60}m`;

        await this.sendAIMessage(
          `All trades resolved!\n\n` +
          `Session P&L: ${currentProgress >= 0 ? '+' : ''}$${currentProgress.toFixed(2)}\n` +
          `Total Trades: ${stats?.totalTrades || session.trades_in_session || 0}\n` +
          `Duration: ${durationText}\n\n` +
          `Session complete. Start a new session when you're ready to trade again.`
        );

        const { goalSessionStateMachine: gsm } = await import('./coordinators/goal-session-state-machine');
        await gsm.transition(this.activeSession!, 'stopped', {
          reason: 'All trades resolved â€” session complete',
          triggeredBy: 'goal-session-live-engine:checkContinuationAfterTradeClose',
        });

        this.stopSession();
        return;
      }

      // Single-trade mode: stop session after trade closure (legacy governance).
      logger.info(LogCategory.AI_TRADING, `GOVERNANCE: Trade closed (${outcome}). Stopping session â€” single-trade mode.`);

      await this.sendAIMessage(
        `${emoji === '+' ? 'âœ…' : 'âŒ'} Trade closed: ${trade.symbol} ${trade.direction?.toUpperCase() || ''}\n\n` +
        `P&L: ${trade.pnl >= 0 ? '+' : ''}$${trade.pnl.toFixed(2)}\n` +
        `Session P&L: $${currentProgress.toFixed(2)}\n\n` +
        `Session complete. Start a new session when you're ready to trade again.`
      );

      const { goalSessionStateMachine: gsm } = await import('./coordinators/goal-session-state-machine');
      await gsm.transition(this.activeSession!, 'stopped', {
        reason: `Trade closed (${trade.outcome}) â€” session auto-stopped (single-trade mode)`,
        triggeredBy: 'goal-session-live-engine:checkContinuationAfterTradeClose',
      });

      this.stopSession();

    } catch (error) {
      console.error('[Goal Live Engine] Error checking continuation after trade close:', error);
      logger.error(LogCategory.AI_TRADING, 'Error in checkContinuationAfterTradeClose', { error });
    }
  }

  /**
   * Force-close all open positions via RPC.
   * GOVERNANCE (2026-02-18): When session stops, ALL trades must close immediately.
   * Uses close_goal_session_trade RPC as SSOT -- does NOT depend on LLM outcome state.
   */
  private async closeAllPositions(reason: string): Promise<void> {
    if (!this.config || !this.activeSession) {
      return;
    }

    const sessionId = this.activeSession;

    const { data: dbOpenTrades } = await supabase
      .from('goal_session_trades')
      .select('id, symbol, current_price, entry_price')
      .eq('goal_session_id', sessionId)
      .eq('status', 'open');

    if (!dbOpenTrades || dbOpenTrades.length === 0) {
      this.openTrades = [];
      return;
    }

    for (const dbTrade of dbOpenTrades) {
      try {
        let closePrice = dbTrade.current_price;

        if (!closePrice) {
          const { data: priceData } = await supabase
            .from('realtime_prices')
            .select('bid')
            .eq('symbol', dbTrade.symbol)
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle();

          closePrice = priceData?.bid || dbTrade.entry_price;
        }

        await supabase.rpc('close_goal_session_trade', {
          p_trade_id: dbTrade.id,
          p_close_price: closePrice,
          p_close_reason: 'session_ended',
          p_goal_session_id: sessionId,
          p_force_close: true,
          p_closed_at: new Date().toISOString()
        });
      } catch (err) {
        logger.error(LogCategory.AI_TRADING, `Failed to force-close trade ${dbTrade.id}`, { error: err });
      }
    }

    this.openTrades = [];
  }

  /**
   * Calculate current balance
   */
  private calculateCurrentBalance(): number {
    if (!this.activeSession) {
      return this.config?.initialBalance || 0;
    }

    const stats = localSessionMemory.getSessionStatistics(`live-${this.activeSession}`);
    return stats?.finalBalance || this.config?.initialBalance || 0;
  }

  /**
   * Save live session summary to database
   */
  private async saveLiveSessionSummary(summary: any): Promise<void> {
    try {
      // Generate learning insights from session
      const stats = summary.statistics;
      const learningInsights: string[] = [];

      // Performance insights
      if (stats.winRate >= 70) {
        learningInsights.push('âœ… Excellent win rate - your pattern recognition is improving');
      } else if (stats.winRate >= 50) {
        learningInsights.push('ðŸ“Š Solid win rate - building consistency');
      } else if (stats.winRate > 0) {
        learningInsights.push('ðŸ“‰ Win rate needs improvement - will adjust strategy next session');
      }

      // Trigger efficiency
      if (stats.triggersDetected > 0) {
        const triggerToTradeRatio = (stats.tradesExecuted / stats.triggersDetected) * 100;
        if (triggerToTradeRatio >= 50) {
          learningInsights.push('ðŸŽ¯ High trigger quality - filtering working well');
        } else if (triggerToTradeRatio < 20) {
          learningInsights.push('âš¡ Many triggers filtered out - being selective');
        }
      }

      // P&L insights
      if (stats.totalPnL > 0) {
        learningInsights.push(`ðŸ’° Profitable session: +$${stats.totalPnL.toFixed(2)}`);
      } else if (stats.totalPnL < 0) {
        learningInsights.push(`ðŸ“š Learning from losses: -$${Math.abs(stats.totalPnL).toFixed(2)}`);
        learningInsights.push('ðŸ”„ Will avoid similar setups next time');
      }

      // Trade count insights
      if (stats.tradesExecuted === 0) {
        learningInsights.push('â³ No trades today - waiting for premium setups');
      } else if (stats.tradesExecuted >= 5) {
        learningInsights.push('ðŸ“ˆ Active session - multiple opportunities found');
      }

      const learningSummary = `
ðŸŽ“ SESSION COMPLETE - What I Learned:

ðŸ“Š Performance:
â€¢ Win Rate: ${stats.winRate.toFixed(1)}%
â€¢ Trades: ${stats.tradesExecuted} executed from ${stats.triggersDetected} triggers
â€¢ P&L: ${stats.totalPnL >= 0 ? '+' : ''}$${stats.totalPnL.toFixed(2)}

ðŸ’¡ Key Insights:
${learningInsights.map(insight => `â€¢ ${insight}`).join('\n')}

ðŸ”® Next Session:
â€¢ I'll remember today's patterns (${stats.winRate >= 50 ? 'repeat winners' : 'avoid losers'})
â€¢ Focus on high-confidence setups (${stats.llmCallsMade} LLM evaluations today)
â€¢ Continue building long-term edge

This learning will carry forward to improve future sessions!
      `.trim();

      try {
        await SystemTableRPCWrapper.createGoalAIConversation(
          this.config!.userId,
          this.activeSession!,
          'ai',
          learningSummary,
          0,
          'gpt-4',
          {
            context: {
              ...summary.statistics,
              learningInsights,
              sessionType: 'live_goal_mode'
            },
            sentiment: stats.totalPnL > 0 ? 'celebratory' : 'educational'
          }
        );
      } catch (error) {
        console.error('[Goal Live Engine] Failed to log learning summary conversation:', error);
      }

      logger.info(LogCategory.AI_TRADING, 'Learning summary sent to user');
      logger.debug(LogCategory.AI_TRADING, `Insights: ${learningInsights.length} generated`);
    } catch (error) {
      console.error('[Goal Live Engine] Error saving summary:', error);
    }
  }

  /**
   * Get current engine status
   */
  getStatus(): LiveEngineStatus {
    const stats = this.activeSession
      ? localSessionMemory.getSessionStatistics(`live-${this.activeSession}`)
      : null;

    return {
      isRunning: this.activeSession !== null,
      sessionId: this.activeSession,
      currentSymbol: this.config?.symbol || null,
      lastCandleTime: this.lastProcessedCandleTime,
      triggersDetected: stats?.triggersDetected || 0,
      llmCallsMade: stats?.llmCallsMade || 0,
      tradesExecuted: stats?.tradesExecuted || 0,
      openTrades: this.openTrades.length,
      currentBalance: this.calculateCurrentBalance(),
      uptime: this.sessionStartTime
        ? Math.floor((Date.now() - this.sessionStartTime.getTime()) / 1000)
        : 0
    };
  }

  /**
   * Check if session is active
   */
  isSessionActive(): boolean {
    return this.activeSession !== null;
  }

  /**
   * Get active session ID
   */
  getActiveSessionId(): string | null {
    return this.activeSession;
  }

  /**
   * Send AI thinking update - shows real-time analysis with change detection
   */
  private async sendAIThinkingUpdate(latestCandle: any, candles: any[], result: any): Promise<void> {
    if (!this.config || !this.activeSession) return;

    const price = latestCandle.close;
    const time = new Date().toLocaleTimeString();

    const ema20 = latestCandle.ema20 || 0;
    const ema50 = latestCandle.ema50 || 0;
    const rsi = latestCandle.rsi || 50;

    const priceDiff = candles.length >= 2 ? price - candles[candles.length - 2].close : 0;
    const priceDirection = priceDiff > 0 ? 'â†‘' : priceDiff < 0 ? 'â†“' : 'â†’';
    const priceChangePercent = candles.length >= 2
      ? ((priceDiff / candles[candles.length - 2].close) * 100).toFixed(3)
      : '0.000';

    const trend = price > ema50 ? 'Bullish' : price < ema50 ? 'Bearish' : 'Neutral';

    // Detect significant changes
    const priceChanged = Math.abs(price - this.lastMarketState.price) / this.lastMarketState.price > 0.001; // 0.1% change
    const trendChanged = trend !== this.lastMarketState.trend;
    const rsiChanged = Math.abs(rsi - this.lastMarketState.rsi) > 5; // 5 point change
    const hasSignificantChange = priceChanged || trendChanged || rsiChanged || result.trigger || result.trade;

    let message = `ðŸ§  Analyzing ${this.config.symbol} (${time})\n`;
    message += `ðŸ“Š Price: $${price.toFixed(2)} (${priceDirection}${Math.abs(parseFloat(priceChangePercent))}%)\n`;
    message += `ðŸ“ˆ Trend: ${trend} | RSI: ${rsi.toFixed(0)}\n`;

    if (result.trade) {
      message += `\nâœ… Trade approved by GPT-4o!\n`;
      message += `ðŸŽ¯ ${result.trade.direction.toUpperCase()} @ $${result.trade.entryPrice}\n`;
      message += `ðŸ“ ${result.trade.reasoning}`;
    } else if (result.trigger) {
      message += `\nðŸ” Setup forming: ${result.trigger.type}\n`;
      message += `ðŸ¤– Validating with GPT-4o...`;
    } else {
      const strategy = await this.getCurrentStrategy();
      if (strategy) {
        message += `\nðŸŽ¯ AI Strategy: ${strategy.mode.toUpperCase()}\n`;
        message += `ðŸ“‹ Conditions: ${strategy.conditions.slice(0, 3).join(' + ')}\n`;
        message += `ðŸŽ² Confidence: ${strategy.confidence}% | Risk: ${strategy.risk_pct}%\n`;
        if (strategy.rationale) {
          message += `ðŸ’­ Rationale: ${strategy.rationale.substring(0, 80)}${strategy.rationale.length > 80 ? '...' : ''}\n`;
        }

        // Check if nothing changed
        if (!hasSignificantChange) {
          message += `â³ No changes - still monitoring conditions (${time})`;
        } else {
          message += `â³ Evaluating setup...`;
        }
      } else {
        message += `\nðŸ¤– Building strategy plan...\n`;
        message += `ðŸ” Analyzing: market structure, regime, adversarial patterns\n`;
        message += `â³ Will share strategy once AI decides approach`;
      }
    }

    // Only send update if something changed OR it's been >2 minutes since last update
    const timeSinceLastUpdate = Date.now() - this.lastAIUpdateTime;
    const shouldSendUpdate = hasSignificantChange || timeSinceLastUpdate > 120000 || result.trade || result.trigger;

    if (!shouldSendUpdate) {
      logger.debug(LogCategory.AI_TRADING, 'Skipping duplicate AI update (no significant changes)');
      return;
    }

    try {
      await SystemTableRPCWrapper.createGoalAIConversation(
        this.config.userId,
        this.activeSession!,
        'ai',
        message,
        0,
        'gpt-4',
        {
          context: {
            scanCount: this.scanCount,
            price,
            symbol: this.config.symbol,
            time,
            trend,
            rsi,
            hasSetup: !!result.trigger,
            hasTrade: !!result.trade
          },
          sentiment: result.trade ? 'encouraging' : 'neutral'
        }
      );

      // Update last state
      this.lastMarketState = { price, trend, rsi };
      this.lastAIMessageContent = message;
      this.lastAIUpdateTime = Date.now();

      logger.debug(LogCategory.AI_TRADING, 'AI update sent with changes');
    } catch (error) {
      console.error('[Goal Live Engine] Failed to log AI thinking update:', error);
    }
  }

  /**
   * Get current strategy from event engine
   */
  private async getCurrentStrategy(): Promise<any | null> {
    try {
      const strategy = (eventBasedLLMEngine as any).currentStrategy;
      return strategy || null;
    } catch {
      return null;
    }
  }

  /**
   * Send scanning status update to AI conversation
   */
  private async sendScanningUpdate(latestCandle: any, trigger: any | null): Promise<void> {
    if (!this.config || !this.activeSession) return;

    const price = latestCandle.close;
    const time = new Date(latestCandle.open_time).toLocaleTimeString();

    let message: string;
    if (trigger) {
      message = `ðŸ“Š Scan ${this.config.symbol} @ ${price.toFixed(5)} - ${trigger.type} trigger detected (${trigger.confidence}% confidence) - Analyzing...`;
    } else {
      const sessionDuration = this.sessionStartTime
        ? Math.floor((Date.now() - this.sessionStartTime.getTime()) / 60000)
        : 0;
      message = `ðŸ” Scanning ${this.config.symbol} @ ${price.toFixed(5)} - No triggers yet. Session running ${sessionDuration}m - Waiting for high-quality setups...`;
    }

    try {
      await SystemTableRPCWrapper.createGoalAIConversation(
        this.config.userId,
        this.activeSession!,
        'ai',
        message,
        0,
        'gpt-4',
        {
          context: {
            scanCount: this.scanCount,
            hasOpenTrades: this.openTrades.length > 0,
            price,
            symbol: this.config.symbol,
            time,
            trigger: trigger?.type || null
          },
          sentiment: trigger ? 'encouraging' : 'neutral'
        }
      );
    } catch (error) {
      console.error('[Goal Live Engine] Failed to log scanning update conversation:', error);
    }
  }

  /**
   * Send trigger detected message
   */
  /**
   * Send a simple AI message to the user
   */
  /**
   * Build detailed evaluation message explaining why symbols were blocked or rejected
   */
  private buildDetailedEvaluationMessage(
    snapshots: Map<string, SymbolSnapshot>,
    decisions: Map<string, AlphaDecision>
  ): string {
    const parts: string[] = [];
    const evaluated = Array.from(snapshots.keys());

    parts.push(`Evaluated ${evaluated.length} symbols: ${evaluated.join(', ')}`);
    parts.push('');

    let blockedCount = 0;
    let noTradeCount = 0;
    let totalConfidence = 0;
    let confidenceCount = 0;
    let weakConsensusCount = 0;
    let lowAtrCount = 0;

    for (const [symbol, snapshot] of snapshots) {
      if (!snapshot.tradeable) {
        blockedCount++;
        const reason = snapshot.blockReason || 'Unknown';
        parts.push(`${symbol}: BLOCKED - ${reason}`);

        if (snapshot.adversarial && snapshot.adversarial.stop_run_classification) {
          const stopRun = snapshot.adversarial.stop_run_classification;
          if (stopRun.type !== 'none') {
            parts.push(`   -> ${stopRun.reasoning}`);
          }
        }
        continue;
      }

      const decision = decisions.get(symbol);
      if (!decision || decision.action === 'NO_TRADE') {
        noTradeCount++;

        if (decision) {
          const conf = decision.confidence || 0;
          totalConfidence += conf;
          confidenceCount++;

          const atrVal = typeof snapshot.atr === 'number' ? snapshot.atr : (snapshot.atr as any)?.value ?? 0;
          if (atrVal > 0 && atrVal < 0.0004) lowAtrCount++;

          if (decision.omega_votes) {
            const votes = decision.omega_votes;
            const buyVotes = [votes.trend, votes.scalper, votes.reversal, votes.volatility, votes.omega8]
              .filter(v => v?.vote === 'BUY').length;
            const sellVotes = [votes.trend, votes.scalper, votes.reversal, votes.volatility, votes.omega8]
              .filter(v => v?.vote === 'SELL').length;

            if (Math.abs(buyVotes - sellVotes) <= 1) weakConsensusCount++;

            const councilSummary = buyVotes > 0 || sellVotes > 0
              ? ` [Council: ${buyVotes}B/${sellVotes}S]`
              : '';
            const reasoningStr = this.reasoningToString(decision.reasoning);
            const reasoning = reasoningStr
              ? ` â€” ${reasoningStr.substring(0, 120)}${reasoningStr.length > 120 ? '...' : ''}`
              : '';
            parts.push(`${symbol}: Alpha ${conf}%${councilSummary}${reasoning}`);

            if (votes.risk && votes.risk.confidence < 30) {
              parts.push(`   -> Risk signal weak (${votes.risk.confidence}%): ${votes.risk.reasoning}`);
            }
          } else {
            const reasoningStr2 = this.reasoningToString(decision.reasoning);
            const reasoning = reasoningStr2
              ? ` â€” ${reasoningStr2.substring(0, 120)}${reasoningStr2.length > 120 ? '...' : ''}`
              : '';
            parts.push(`${symbol}: Alpha ${conf}%${reasoning}`);
          }
        } else {
          parts.push(`${symbol}: No decision returned`);
        }
      }
    }

    parts.push('');

    if (blockedCount + noTradeCount === evaluated.length) {
      const avgConf = confidenceCount > 0 ? Math.round(totalConfidence / confidenceCount) : 0;
      const currentHour = new Date().getUTCHours();
      const isAsianSession = currentHour >= 0 && currentHour < 8;
      const isPreLondon = currentHour >= 6 && currentHour < 8;

      if (blockedCount === evaluated.length) {
        parts.push('All pairs blocked by data quality or adversarial checks. System will retry when clean price data is available.');
      } else if (lowAtrCount >= Math.ceil(confidenceCount * 0.6)) {
        parts.push(`Low volatility environment detected across ${lowAtrCount}/${confidenceCount} pairs. Alpha requires sufficient ATR to place valid SL/TP levels. Setups typically emerge during session opens or volatility spikes.`);
      } else if (weakConsensusCount >= Math.ceil(confidenceCount * 0.5)) {
        parts.push(`Mixed Omega sensor readings on ${weakConsensusCount}/${confidenceCount} pairs. Alpha evaluated all signals â€” split votes are inputs, not a veto. No pair produced sufficient structural conviction for execution. Continuing to monitor for clearer directional structure.`);
      } else if (isAsianSession && !isPreLondon) {
        parts.push(`Asian session is typically range-bound with lower follow-through. London open (08:00 UTC) often produces the clearest structural setups.`);
      } else if (avgConf > 0 && avgConf < 50) {
        parts.push(`No pair produced structural conviction sufficient for execution this cycle. Continuing to monitor for setup development.`);
      } else {
        parts.push('No high-quality setups found across all pairs. System will scan again next cycle.');
      }
    }

    return parts.join('\n');
  }

  // CCIP-2026-03-18: SSOT for NO_TRADE summary text.
  // Previously, NoTradesFoundDialog.tsx contained hardcoded template strings selected by
  // a shallow keyword match on "conflict"/"disagree". That meant the UI never showed
  // Alpha's actual contextual reasoning â€” only a generic placeholder. This method is the
  // single authoritative source for the human-readable summary. It reads omega_votes and
  // ATR data already present on each decision object and generates a context-aware string
  // that accurately reflects why no trade was taken this cycle.
  private buildNoTradeSummary(omegaDecisions: Map<string, any>): string {
    const decisions = Array.from(omegaDecisions.values()).filter(Boolean);
    if (decisions.length === 0) return 'No pairs were evaluated this cycle.';

    let lowAtrCount = 0;
    let weakConsensusCount = 0;
    let blockedCount = 0;
    let totalConfidence = 0;
    let confidenceCount = 0;
    let bestConfidence = 0;
    let bestSymbol = '';

    for (const [symbol, decision] of omegaDecisions) {
      if (!decision) {
        blockedCount++;
        continue;
      }

      const conf = decision.confidence || decision.trade_confidence || 0;
      totalConfidence += conf;
      confidenceCount++;

      if (conf > bestConfidence) {
        bestConfidence = conf;
        bestSymbol = symbol;
      }

      const atrRaw = decision.atr_value ?? decision.atr ?? 0;
      const atrNum = typeof atrRaw === 'number' ? atrRaw : (atrRaw as any)?.value ?? 0;
      if (atrNum > 0 && atrNum < 0.0004) lowAtrCount++;

      if (decision.omega_votes) {
        const v = decision.omega_votes;
        const buyVotes = [v.trend, v.scalper, v.reversal, v.volatility, v.omega8]
          .filter((x: any) => x?.vote === 'BUY').length;
        const sellVotes = [v.trend, v.scalper, v.reversal, v.volatility, v.omega8]
          .filter((x: any) => x?.vote === 'SELL').length;
        if (Math.abs(buyVotes - sellVotes) <= 1) weakConsensusCount++;
      }
    }

    const totalPairs = omegaDecisions.size;
    const avgConf = confidenceCount > 0 ? Math.round(totalConfidence / confidenceCount) : 0;
    const currentHour = new Date().getUTCHours();
    const isAsianSession = currentHour >= 0 && currentHour < 8;
    const isPreLondon = currentHour >= 6 && currentHour < 8;
    const bestCandidateSuffix = bestSymbol && bestConfidence > 0
      ? ` Alpha was most structurally convicted in ${bestSymbol} â€” structural edge was insufficient for execution this cycle.`
      : '';

    if (blockedCount === totalPairs) {
      return 'All pairs were blocked by data quality or adversarial checks. Alpha will retry when clean price data is available.';
    }

    if (lowAtrCount >= Math.ceil(confidenceCount * 0.6)) {
      return `Low volatility environment detected across ${lowAtrCount}/${totalPairs} pairs. Alpha requires sufficient ATR to place structurally valid SL/TP levels. Setups typically emerge during session opens or news-driven spikes.${bestCandidateSuffix}`;
    }

    if (weakConsensusCount >= Math.ceil(confidenceCount * 0.5)) {
      return `Mixed Omega sensor readings on ${weakConsensusCount}/${totalPairs} pairs. Alpha evaluated all signals â€” split votes are inputs, not a veto. No pair produced sufficient structural conviction for execution this cycle.${bestCandidateSuffix}`;
    }

    if (isAsianSession && !isPreLondon) {
      return `Asian session is typically range-bound with lower follow-through. London open (08:00 UTC) often produces the clearest structural setups.${bestCandidateSuffix}`;
    }

    if (avgConf > 0 && avgConf < 60) {
      return `Alpha scanned all ${totalPairs} pairs and found no qualifying structural setups this cycle. No pair produced an edge Alpha was confident enough to take.`;
    }

    return `Alpha scanned ${totalPairs} pairs and found no qualifying setups this cycle. Market structure did not meet execution criteria.${bestCandidateSuffix}`;
  }

  private buildRejectionContext(
    omegaDecisions: Map<string, any>,
    _snapshots: SymbolSnapshot[]
  ): NoTradeRejectionContext {
    // CCIP-2026-0427E-STYLE-CONSOLIDATION: Single-style platform.
    const currentStyle = this.config?.tradeStyle?.toUpperCase() || 'MICRO_INTRADAY';
    let hasWeakConsensus = false;
    const symbolReasons: NoTradeRejectionContext['symbolReasons'] = [];

    for (const [symbol, decision] of omegaDecisions) {
      const reasoning = this.reasoningToString(decision?.reasoning).toLowerCase();

      if (reasoning.includes('conflict') || reasoning.includes('disagree') || reasoning.includes('weak consensus')) {
        hasWeakConsensus = true;
      }

      if (decision) {
        const rawReasoning: string = this.reasoningToString(decision.reasoning) || decision.marketThesis || 'No details available';
        const truncated = rawReasoning.length > 500 ? rawReasoning.substring(0, 500).trim() + '...' : rawReasoning;
        symbolReasons.push({
          symbol,
          action: decision.action || 'NO_TRADE',
          reasoning: truncated,
          // CCIP-2026-0510C: Prefer continuous per-scan confidence over tier midpoint so
          // NoTradesFoundDialog differentiates scans that would otherwise all show 65%.
          confidence: (decision as any).confidence_continuous ?? decision.confidence ?? decision.trade_confidence ?? 0,
          execution_status: decision.execution_status,
          directional_lean: decision.directional_lean,
          lean_confidence: decision.lean_confidence,
          // CCIP-2026-0415: Decision origin classification â€” passes through to NoTradesFoundDialog UI.
          decision_origin: decision.decision_origin ?? undefined,
          alpha_original_action: decision.alpha_original_decision?.action ?? undefined,
          alpha_original_confidence: decision.alpha_original_decision?.confidence ?? undefined,
          alpha_original_reasoning: decision.alpha_original_decision?.reasoning ?? undefined,
          // CCIP-2026-0415B: Pass Alpha's raw tier text so the UI can show both label and number.
          confidence_tier: decision.confidence_tier ?? undefined,
          // CCIP-2026-0427B: Wait-intent suppressed due to Entry Monitor being off.
          wait_intent_available_for_monitor_off: decision.wait_intent_available_for_monitor_off ?? false,
          wait_intent_metadata: decision.wait_intent_metadata ?? undefined,
        });
      }
    }

    symbolReasons.sort((a, b) => b.confidence - a.confidence);

    // CCIP (2026-02-17): Constraint sandwich is no longer a blocker.
    // Envelope bounds define style walls. Noise floor is advisory intelligence.
    // No symbols are "sandwiched" -- all styles are always viable.
    return {
      currentStyle,
      constraintSandwichSymbols: [],
      suggestedStyles: [],
      hasWeakConsensus,
      symbolReasons,
      summary: this.buildNoTradeSummary(omegaDecisions),
    };
  }

  private emitNoTradeEvent(rejectionContext?: NoTradeRejectionContext): void {
    this.scanCompleteNoTrade = true;
    this.stopPolling();
    logger.info(LogCategory.AI_TRADING, 'Full scan complete - no executable trades found. Polling halted.');

    // SSOT FIX (CCIP 2026-02-25): The database is the authoritative source of truth for
    // session state. Previously only no_trade_found_at was written and a browser event
    // was dispatched. If the event was missed (tab backgrounded, component unmounted),
    // the session stayed in 'scanning' status indefinitely â€” appearing stuck in the admin.
    // Now we atomically set status='user_stopped' AND no_trade_found_at in a single write.
    // The browser event remains as a UI hint but is no longer the authority on session state.
    if (this.activeSession) {
      const now = new Date().toISOString();
      supabase
        .from('goal_sessions')
        .update({
          status: 'user_stopped',
          no_trade_found_at: now,
          completed_at: now,
          updated_at: now
        })
        .eq('id', this.activeSession)
        .eq('status', 'scanning')
        .then(({ error }) => {
          if (error) {
            logger.warn(LogCategory.AI_TRADING, `[emitNoTradeEvent] Failed to close session in DB: ${error.message}`);
          } else {
            logger.info(LogCategory.AI_TRADING, `[emitNoTradeEvent] Session ${this.activeSession} closed in DB (status=user_stopped, no_trade_found_at set).`);
          }
        });
    }

    if (typeof window !== 'undefined' && this.activeSession) {
      window.dispatchEvent(new CustomEvent('alpha-scan-no-trade', {
        detail: {
          sessionId: this.activeSession,
          timestamp: Date.now(),
          rejectionContext: rejectionContext || null
        }
      }));
    }
  }

  private async sendAIMessage(message: string): Promise<void> {
    if (!this.activeSession || !this.config) {
      return;
    }

    try {
      await SystemTableRPCWrapper.createGoalAIConversation(
        this.config.userId,
        this.activeSession,
        'ai',
        message,
        0,
        'gpt-4',
        { sentiment: 'neutral' }
      );
    } catch (error) {
      console.error('[Goal Live Engine] Failed to send AI message:', error);
    }
  }

  /**
   * Log notification to goal_notifications table for audit trail
   * This creates a permanent record of all trade-related events
   */
  private async logNotification(
    type: 'forecast' | 'signal' | 'progress' | 'alert' | 'completion',
    title: string,
    message: string,
    priority: 'low' | 'medium' | 'high' | 'critical' = 'medium',
    data?: any
  ): Promise<void> {
    if (!this.activeSession || !this.config) {
      return;
    }

    try {
      const validatedPriority = this.validatePriority(priority);
      const validatedType = this.validateNotificationType(type);

      // Validate required fields before attempting insert
      if (!this.activeSession || typeof this.activeSession !== 'string') {
        return;
      }

      if (!this.config.userId || typeof this.config.userId !== 'string') {
        return;
      }

      if (!validatedType || typeof validatedType !== 'string') {
        return;
      }

      if (!title || typeof title !== 'string') {
        return;
      }

      if (!message || typeof message !== 'string') {
        return;
      }

      // Ensure metadata is a valid object
      const notificationMetadata = data && typeof data === 'object' ? data : {};

      const { error } = await supabase.from('goal_notifications').insert({
        goal_session_id: this.activeSession.trim(),
        user_id: this.config.userId.trim(),
        type: validatedType,
        priority: validatedPriority,
        title: title.trim(),
        message: message.trim(),
        metadata: notificationMetadata,
        delivered_at: new Date().toISOString(),
        channels: ['in_app']
      });

      if (error) {
        logger.error(LogCategory.AI_TRADING, 'Failed to insert notification', { error, title, type: validatedType, priority: validatedPriority });
      } else {
      }
    } catch (error) {
      console.error('[Goal Live Engine] Failed to log notification (exception)', {
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
        context: {
          title,
          type,
          priority
        }
      });
      logger.error(LogCategory.AI_TRADING, 'Notification logging exception', { error, title, type });
    }
  }

  private validatePriority(priority: any): 'low' | 'medium' | 'high' | 'critical' {
    const validPriorities = ['low', 'medium', 'high', 'critical'];
    if (validPriorities.includes(priority)) {
      return priority;
    }
    if (priority === 'urgent') {
      return 'critical';
    }
    return 'medium';
  }

  /**
   * Validate notification type against database constraint
   * SSOT: Must match valid_notification_type CHECK constraint in goal_notifications table
   * Source: 20251227093949_fix_notification_type_constraint_final.sql
   */
  private validateNotificationType(type: any): string | null {
    const validTypes = [
      'forecast', 'signal', 'progress', 'alert', 'completion',
      'mid_trade_trigger', 'mid_trade_evaluation', 'mid_trade_action', 'mid_trade_alert',
      'session_ended', 'session_started', 'continuation_required', 'scanning_timeout',
      'trade_entry', 'trade_closed', 'goal_achieved',
      'price_alert', 'sl_triggered', 'tp_triggered',
      'system_alert', 'warning', 'info'
    ];

    if (validTypes.includes(type)) {
      return type;
    }

    // Fallback mapping for common variations
    const typeMap: Record<string, string> = {
      'entry': 'trade_entry',
      'closed': 'trade_closed',
      'achieved': 'goal_achieved',
      'timeout': 'scanning_timeout',
      'sl': 'sl_triggered',
      'tp': 'tp_triggered',
      'mid_trade': 'mid_trade_alert'
    };

    if (typeMap[type]) {
      return typeMap[type];
    }

    return null;
  }

  private async sendTriggerDetectedMessage(trigger: any, latestCandle: any): Promise<void> {
    if (!this.config || !this.activeSession) return;

    const message = `ðŸŽ¯ Potential setup detected on ${this.config.symbol}! Type: ${trigger.type} | Confidence: ${trigger.confidence}% | Initiating 5-layer validation...`;

    try {
      await SystemTableRPCWrapper.createGoalAIConversation(
        this.config.userId,
        this.activeSession,
        'ai',
        message,
        0,
        'gpt-4',
        {
          context: {
            trigger,
            price: latestCandle.close,
            trigger_type: trigger.type,
            confidence: trigger.confidence
          },
          sentiment: 'neutral'
        }
      );
    } catch (error) {
      console.error('[Goal Live Engine] Failed to log trigger detected conversation:', error);
    }
  }

  /**
   * Check for mid-trade triggers and evaluate with LLM if needed
   */
  private async checkMidTradeTriggers(
    trade: SimulatedTrade,
    allCandles: any[],
    latestCandle: any
  ): Promise<void> {
    if (!this.config || !this.activeSession) return;

    // Build market conditions from candles
    const marketConditions: MarketConditions = {
      currentPrice: latestCandle.close,
      ohlc: allCandles,
      indicators: {
        vwap: latestCandle.vwap,
        ema20: latestCandle.ema20,
        ema50: latestCandle.ema50
      },
      priceAction: {
        trend: this.detectTrend(allCandles),
        volatility: this.detectVolatility(allCandles),
        momentum: this.detectMomentum(allCandles)
      }
    };

    // Fetch goal session data for goal-aware triggers
    const { data: goalSession } = await supabase
      .from('goal_sessions')
      .select('target_value')
      .eq('id', this.activeSession)
      .single();

    // Calculate current progress from closed trades
    const { data: closedTrades } = await supabase
      .from('goal_session_trades')
      .select('profit_loss')
      .eq('goal_session_id', this.activeSession)
      .eq('status', 'closed');

    const currentProgress = closedTrades?.reduce((sum, t) => sum + (t.profit_loss || 0), 0) || 0;
    const targetValue = goalSession?.target_value || 100;

    // Check for triggers (goal feasibility is determined at execution time, not during trade)
    const triggerResult = midTradeTriggerDetector.checkForTriggers(
      trade,
      marketConditions
    );

    if (triggerResult.triggered && triggerResult.shouldCallLLM) {
      logger.debug(LogCategory.AI_TRADING, `Mid-trade trigger: ${triggerResult.triggerType} - ${triggerResult.triggerReason}`);

      // Send trigger notification to AI conversation
      await this.sendMidTradeTriggerMessage(triggerResult, trade, latestCandle);

      // Insert mid-trade trigger notification
      await this.insertMidTradeNotification('mid_trade_trigger', trade, latestCandle, {
        trigger_type: triggerResult.triggerType,
        trigger_reason: triggerResult.triggerReason,
        confidence: triggerResult.confidence
      }, 'high');

      // Call LLM for evaluation (goal context not included - goal feasibility determined at execution time)
      const evaluation = await llmMidTradeEvaluator.evaluateTrade(
        {
          trade,
          marketConditions,
          trigger: triggerResult
        },
        this.config.userId
      );

      logger.info(LogCategory.AI_TRADING, `Mid-trade LLM: ${evaluation.recommendation} (${evaluation.confidence}% confidence)`);
      logger.debug(LogCategory.AI_TRADING, `Reasoning: ${evaluation.reasoning}`);
      logger.debug(LogCategory.AI_TRADING, `Cost: $${evaluation.costUsd.toFixed(4)} | Tokens: ${evaluation.tokensUsed}`);

      // Send LLM evaluation to AI conversation
      await this.sendMidTradeEvaluationMessage(evaluation, trade, latestCandle);

      // Insert mid-trade evaluation notification
      await this.insertMidTradeNotification('mid_trade_evaluation', trade, latestCandle, {
        trigger_type: triggerResult.triggerType,
        trigger_reason: triggerResult.triggerReason,
        llm_recommendation: evaluation.recommendation,
        llm_reasoning: evaluation.reasoning,
        confidence: evaluation.confidence
      }, evaluation.recommendation === 'EXIT_IMMEDIATELY' ? 'urgent' : 'medium');

      // Validate and apply recommendation
      await this.applyMidTradeRecommendation(evaluation, trade);
    }
  }

  /**
   * Apply LLM mid-trade recommendation with hard rule validation
   */
  private async applyMidTradeRecommendation(
    evaluation: any,
    trade: SimulatedTrade
  ): Promise<void> {
    if (!this.config || !this.activeSession) return;

    // Validate recommendation against hard rules
    const validation = llmMidTradeEvaluator.validateRecommendation(evaluation, trade);

    if (!validation.isValid) {
      logger.warn(LogCategory.AI_TRADING, `Mid-trade recommendation rejected: ${validation.violations.join(', ')}`);

      // Send rejection message
      try {
        await SystemTableRPCWrapper.createGoalAIConversation(
          this.config.userId,
          this.activeSession,
          'ai',
          `âš ï¸ LLM recommendation rejected: ${validation.violations.join('. ')}. Keeping current parameters for safety.`,
          0,
          'gpt-4',
          {
            context: { evaluation, validation },
            sentiment: 'cautionary'
          }
        );
      } catch (error) {
        console.error('[Goal Live Engine] Failed to log recommendation rejection conversation:', error);
      }

      return;
    }

    // Determine if this recommendation requires user alert
    const requiresUserAlert = evaluation.recommendation === 'EXIT_IMMEDIATELY' ||
                              evaluation.recommendation === 'TAKE_PROFIT_EARLY';

    // Apply recommendation with smart routing
    let actionMessage = '';

    if (requiresUserAlert) {
      // Critical action - create alert notification with countdown
      const latestPrice = evaluation.suggestedActions?.exitPrice || trade.entryPrice;

      actionMessage = `ðŸŽ¯ LLM Evaluation (${evaluation.processingTimeMs}ms): "${evaluation.reasoning}"\n\nRecommendation: ${evaluation.recommendation} | Confidence: ${evaluation.confidence}%`;

      // Create alert notification (will trigger popup modal)
      const autoExecuteAt = new Date(Date.now() + 30000); // 30 seconds from now

      await supabase.from('goal_notifications').insert({
        user_id: this.config.userId,
        goal_session_id: this.activeSession,
        type: 'mid_trade_alert',
        title: evaluation.recommendation === 'EXIT_IMMEDIATELY' ? 'Emergency Exit Required' : 'Take Profit Early',
        message: actionMessage,
        priority: 'critical',
        requires_user_alert: true,
        auto_execute_at: autoExecuteAt.toISOString(),
        executed: false,
        viewed: false,
        trade_context: {
          trade_id: trade.id,
          symbol: trade.symbol,
          direction: trade.direction,
          entry_price: trade.entryPrice,
          current_price: latestPrice,
          stop_loss: trade.stopLoss,
          take_profit: trade.takeProfit,
          current_pnl: (latestPrice - trade.entryPrice) * trade.positionSize * 10
        },
        recommendation_data: {
          recommendation: evaluation.recommendation,
          confidence: evaluation.confidence,
          reasoning: evaluation.reasoning,
          suggestedActions: evaluation.suggestedActions,
          processingTimeMs: evaluation.processingTimeMs,
          costUsd: evaluation.costUsd
        },
        trigger_type: trigger.triggerType
      });

      // Log to AI conversation (informational only - execution will happen after countdown)
      await SystemTableRPCWrapper.createGoalAIConversation(
        this.config.userId,
        this.activeSession!,
        'ai',
        actionMessage,
        0,
        'gpt-4',
        {
          context: {
            evaluation,
            trade_id: trade.id,
            recommendation: evaluation.recommendation,
            confidence: evaluation.confidence,
            auto_execute_in_seconds: 30,
            alert_created: true
          },
          sentiment: evaluation.recommendation === 'EXIT_IMMEDIATELY' ? 'cautionary' : 'neutral'
        }
      );

      logger.info(LogCategory.AI_TRADING, `Mid-trade alert created: ${evaluation.recommendation} (auto-execute in 30s)`);
    } else {
      // Non-critical action - execute immediately
      switch (evaluation.recommendation) {
        case 'HOLD':
          actionMessage = `âœ“ LLM Decision: Continue holding position. ${evaluation.reasoning}`;
          break;

        case 'MOVE_SL':
          if (evaluation.suggestedActions?.newStopLoss) {
            trade.stopLoss = evaluation.suggestedActions.newStopLoss;
            actionMessage = `âœ“ Stop Loss adjusted to ${trade.stopLoss.toFixed(5)}. ${evaluation.reasoning}`;

            // Update database
            await supabase
              .from('goal_session_trades')
              .update({ stop_loss: trade.stopLoss })
              .eq('id', trade.id);
          }
          break;

        case 'MOVE_TP':
          if (evaluation.suggestedActions?.newTakeProfit) {
            trade.takeProfit = evaluation.suggestedActions.newTakeProfit;
            actionMessage = `âœ“ Take Profit adjusted to ${trade.takeProfit.toFixed(5)}. ${evaluation.reasoning}`;

            // Update database
            await supabase
              .from('goal_session_trades')
              .update({ take_profit: trade.takeProfit })
              .eq('id', trade.id);
          }
          break;

        default:
          actionMessage = `âœ“ LLM Decision: ${evaluation.recommendation}`;
      }

      // Send action message to AI conversation
      try {
        await SystemTableRPCWrapper.createGoalAIConversation(
          this.config.userId,
          this.activeSession!,
          'ai',
          actionMessage,
          0,
          'gpt-4',
          {
            context: {
              evaluation,
              trade_id: trade.id,
              recommendation: evaluation.recommendation,
              confidence: evaluation.confidence,
              new_sl: trade.stopLoss,
              new_tp: trade.takeProfit
            },
            sentiment: 'neutral'
          }
        );
      } catch (error) {
        console.error('[Goal Live Engine] Failed to log mid-trade action conversation:', error);
      }

      // Insert standard notification (no popup)
      const latestPrice = evaluation.suggestedActions?.exitPrice || trade.entryPrice;
      await this.insertMidTradeNotification('mid_trade_action', trade, { close: latestPrice }, {
        trigger_type: 'Action Applied',
        trigger_reason: actionMessage,
        llm_recommendation: evaluation.recommendation,
        llm_reasoning: evaluation.reasoning,
        action_taken: evaluation.recommendation,
        confidence: evaluation.confidence
      }, 'medium');

      logger.info(LogCategory.AI_TRADING, `Mid-trade action executed: ${evaluation.recommendation}`);
    }
  }

  /**
   * Send mid-trade trigger notification
   */
  private async sendMidTradeTriggerMessage(trigger: any, trade: SimulatedTrade, candle: any): Promise<void> {
    if (!this.config || !this.activeSession) return;

    let message = '';
    let sentiment: 'encouraging' | 'neutral' | 'warning' = 'neutral';

    // Customize message based on trigger type
    if (trigger.triggerType === 'goal_50_percent') {
      message = `ðŸŽ¯ Halfway Milestone! ${trigger.triggerReason}\n\nAlpha is evaluating momentum and market conditions to optimize this position for the best chance of reaching your goal.`;
      sentiment = 'encouraging';
    } else if (trigger.triggerType === 'goal_70_percent') {
      message = `ðŸ”¥ 70% Progress! ${trigger.triggerReason}\n\nAlpha is analyzing whether to:\nâ€¢ Move stop loss to breakeven for protection\nâ€¢ Let it run to full TP\nâ€¢ Consider early profit capture\n\nEvaluating now...`;
      sentiment = 'encouraging';
    } else if (trigger.triggerType === 'goal_90_percent') {
      message = `ðŸš€ 90% to Goal! ${trigger.triggerReason}\n\nAlpha is making a critical decision:\nâ€¢ Close now and secure the goal?\nâ€¢ Let it run for full profit?\nâ€¢ Protect with tighter stop loss?\n\nLLM evaluation in progress...`;
      sentiment = 'encouraging';
    } else {
      message = `âš ï¸ Mid-Trade Event: ${trigger.triggerReason}. Requesting LLM evaluation...`;
      sentiment = 'neutral';
    }

    try {
      await SystemTableRPCWrapper.createGoalAIConversation(
        this.config.userId,
        this.activeSession!,
        'ai',
        message,
        0,
        'gpt-4',
        {
          context: {
            trigger,
            trade_id: trade.id,
            trigger_type: trigger.triggerType,
            confidence: trigger.confidence,
            current_price: candle.close,
            goal_metadata: trigger.metadata
          },
          sentiment
        }
      );
    } catch (error) {
      console.error('[Goal Live Engine] Failed to log mid-trade trigger conversation:', error);
    }
  }

  /**
   * Send LLM mid-trade evaluation results
   */
  private async sendMidTradeEvaluationMessage(evaluation: any, trade: SimulatedTrade, candle: any): Promise<void> {
    if (!this.config || !this.activeSession) return;

    const emoji = evaluation.recommendation === 'EXIT_IMMEDIATELY' ? 'âŒ' :
                   evaluation.recommendation === 'TAKE_PROFIT_EARLY' ? 'ðŸŽ¯' :
                   evaluation.recommendation === 'HOLD' ? 'âœ“' : 'ðŸ“Š';

    const message = `${emoji} LLM Evaluation (${evaluation.processingTimeMs}ms): ${evaluation.reasoning}\\n` +
      `Recommendation: ${evaluation.recommendation} | Confidence: ${evaluation.confidence}%`;

    try {
      await SystemTableRPCWrapper.createGoalAIConversation(
        this.config.userId,
        this.activeSession!,
        'ai',
        message,
        0,
        'gpt-4',
        {
          context: {
            evaluation,
            trade_id: trade.id,
            recommendation: evaluation.recommendation,
            confidence: evaluation.confidence,
            cost_usd: evaluation.costUsd,
            tokens_used: evaluation.tokensUsed
          },
          sentiment: 'neutral'
        }
      );
    } catch (error) {
      console.error('[Goal Live Engine] Failed to log mid-trade evaluation conversation:', error);
    }
  }

  /**
   * Insert mid-trade notification for real-time alerts
   */
  private async insertMidTradeNotification(
    type: 'mid_trade_trigger' | 'mid_trade_evaluation' | 'mid_trade_action',
    trade: SimulatedTrade,
    candle: any,
    recommendationData: any,
    priority: 'urgent' | 'high' | 'medium' | 'low'
  ): Promise<void> {
    if (!this.config || !this.activeSession) return;

    const currentPrice = candle.close;
    const pnl = trade.direction === 'buy'
      ? (currentPrice - trade.entryPrice) * trade.positionSize
      : (trade.entryPrice - currentPrice) * trade.positionSize;
    const pnlPercentage = ((pnl / (trade.entryPrice * trade.positionSize)) * 100);
    const dollarPerPip = calculateDollarPerPip(trade.symbol, trade.positionSize);
    const pipInfo = getCurrencyPipInfo(trade.symbol);
    const pipsToRisk = Math.abs(trade.entryPrice - trade.stopLoss) / pipInfo.pipValue;
    const riskAmount = dollarPerPip * pipsToRisk;
    const rMultiple = riskAmount > 0 ? pnl / riskAmount : 0;
    const timeInTrade = Date.now() - new Date(trade.entryTime).getTime();
    const timeInTradeMinutes = Math.floor(timeInTrade / 60000);

    const notification = {
      user_id: this.config.userId,
      goal_session_id: this.activeSession,
      type,
      message: recommendationData.trigger_reason || recommendationData.llm_recommendation || 'Mid-trade update',
      viewed: false,
      priority,
      trade_context: {
        trade_id: trade.id,
        symbol: trade.symbol,
        direction: trade.direction,
        entry_price: trade.entryPrice,
        current_price: currentPrice,
        stop_loss: trade.stopLoss,
        take_profit: trade.takeProfit,
        pnl: parseFloat(pnl.toFixed(2)),
        pnl_percentage: parseFloat(pnlPercentage.toFixed(2)),
        r_multiple: parseFloat(rMultiple.toFixed(2)),
        time_in_trade_minutes: timeInTradeMinutes
      },
      recommendation_data: {
        trigger_type: recommendationData.trigger_type,
        trigger_reason: recommendationData.trigger_reason,
        llm_recommendation: recommendationData.llm_recommendation || 'Evaluating',
        llm_reasoning: recommendationData.llm_reasoning || '',
        action_taken: recommendationData.action_taken || 'Pending',
        confidence: recommendationData.confidence || 0
      },
      trigger_type: recommendationData.trigger_type
    };

    try {
      const { data, error } = await supabase.from('goal_notifications').insert(notification).select().single();
      if (error) {
      } else {
        logger.debug(LogCategory.AI_TRADING, `âœ“ Inserted ${type} notification for trade ${trade.id}`, data);
      }
    } catch (error) {
      console.error(`[Goal Live Engine] Exception inserting ${type} notification:`, error);
      console.error('[Goal Live Engine] Notification data:', notification);
    }
  }

  /**
   * Detect trend from candles (simple EMA-based)
   */
  private detectTrend(candles: any[]): string {
    if (candles.length < 20) return 'unknown';

    const latest = candles[candles.length - 1];
    if (!latest.ema20 || !latest.ema50) return 'unknown';

    if (latest.close > latest.ema20 && latest.ema20 > latest.ema50) return 'bullish';
    if (latest.close < latest.ema20 && latest.ema20 < latest.ema50) return 'bearish';
    return 'neutral';
  }

  /**
   * Detect volatility from candles (simple ATR-based)
   */
  private detectVolatility(candles: any[]): string {
    if (candles.length < 10) return 'unknown';

    const recent10 = candles.slice(-10);
    const avgRange = recent10.reduce((sum, c) => sum + (c.high - c.low), 0) / 10;

    // Simple thresholds for forex
    if (avgRange > 0.001) return 'high';
    if (avgRange > 0.0005) return 'medium';
    return 'low';
  }

  /**
   * Detect momentum from candles (simple price change)
   */
  private detectMomentum(candles: any[]): string {
    if (candles.length < 5) return 'unknown';

    const recent = candles.slice(-5);
    const priceChange = ((recent[4].close - recent[0].close) / recent[0].close) * 100;

    if (Math.abs(priceChange) > 0.5) return priceChange > 0 ? 'strong_up' : 'strong_down';
    if (Math.abs(priceChange) > 0.2) return priceChange > 0 ? 'moderate_up' : 'moderate_down';
    return 'weak';
  }

  /**
   * Generate intelligent post-trade analysis using LLM
   */
  private async generatePostTradeAnalysis(trade: SimulatedTrade, stats: any): Promise<string> {
    try {
      const isWin = trade.outcome === 'win';
      const tradeDuration = Math.floor((trade.exitTime!.getTime() - trade.entryTime.getTime()) / 60000);

      const prompt = `Analyze this completed trade and provide educational insights:

TRADE DETAILS:
- Symbol: ${trade.symbol}
- Direction: ${trade.direction.toUpperCase()}
- Entry: ${trade.entryPrice.toFixed(5)}
- Exit: ${trade.exitPrice?.toFixed(5)} (${trade.exitReason || 'Unknown'})
- Result: ${isWin ? 'WIN' : 'LOSS'}
- P&L: $${trade.pnl.toFixed(2)}
- Duration: ${tradeDuration} minutes
- Setup Type: ${trade.triggerType}
- Initial Confidence: ${trade.confidence}%

SESSION CONTEXT:
- Total Trades: ${stats.totalTrades}
- Win Rate: ${((stats.winningTrades / stats.totalTrades) * 100).toFixed(0)}%
- Total P&L: $${stats.totalPnL.toFixed(2)}

Provide:
1. Why did this trade win/lose?
2. What can we learn from this outcome?
3. Should we adjust our approach for similar setups?
4. Brief actionable insight (1-2 sentences)

Keep response under 100 words, educational tone.`;

      const response = await openAIClient.chat([
        {
          role: 'system',
          content: 'You are a professional trading mentor providing concise, educational post-trade analysis. Focus on learning and improvement.'
        },
        {
          role: 'user',
          content: prompt
        }
      ], {
        model: LIGHT_MODEL,
        temperature: 0.4,
        max_tokens: 200
      });

      return `ðŸ’¡ ${response.choices[0]?.message?.content || ''}`;

    } catch (error) {
      console.error('[Post-Trade Analysis] LLM error:', error);

      // Fallback to template if LLM fails
      const isWin = trade.outcome === 'win';
      return isWin
        ? `ðŸ’¡ Analysis: Setup executed well. ${trade.triggerType} pattern performed as expected. Confidence ${trade.confidence}% was justified.`
        : `ðŸ’¡ Analysis: ${trade.exitReason || 'Trade closed'}. Initial setup quality was ${trade.confidence}%. Market conditions changed after entry.`;
    }
  }

  /**
   * Send trade monitoring update for open positions
   */
  private async sendTradeMonitoringUpdate(latestCandle: any): Promise<void> {
    if (!this.config || !this.activeSession || this.openTrades.length === 0) return;

    const trade = this.openTrades[0]; // Monitor first open trade
    const currentPrice = latestCandle.close;
    const isLong = trade.direction === 'buy';
    const pipInfo = getCurrencyPipInfo(trade.symbol);

    // Calculate current P&L using proper pip value and dollar per pip
    const priceDiff = isLong
      ? (currentPrice - trade.entryPrice)
      : (trade.entryPrice - currentPrice);
    const pips = priceDiff / pipInfo.pipValue;
    const dollarPerPip = calculateDollarPerPip(trade.symbol, trade.positionSize);
    const pnl = pips * dollarPerPip;

    // Calculate time open
    const timeOpen = Math.floor((Date.now() - trade.entryTime.getTime()) / 60000);

    // Calculate distance to TP and SL using proper pip value
    const distanceToTP = isLong
      ? ((trade.takeProfit - currentPrice) / pipInfo.pipValue)
      : ((currentPrice - trade.takeProfit) / pipInfo.pipValue);
    const distanceToSL = isLong
      ? ((currentPrice - trade.stopLoss) / pipInfo.pipValue)
      : ((trade.stopLoss - currentPrice) / pipInfo.pipValue);

    let sentiment = 'neutral';
    let emoji = 'ðŸ”„';
    let statusText = 'Holding';

    if (pnl > 10) {
      sentiment = 'encouraging';
      emoji = 'ðŸ“ˆ';
      statusText = 'In profit';
    } else if (pnl < -10) {
      sentiment = 'cautionary';
      emoji = 'âš ï¸';
      statusText = 'Underwater';
    }

    if (Math.abs(distanceToSL) < 5) {
      sentiment = 'cautionary';
      emoji = 'ðŸš¨';
      statusText = 'Near stop loss';
    } else if (Math.abs(distanceToTP) < 5) {
      sentiment = 'encouraging';
      emoji = 'ðŸŽ¯';
      statusText = 'Near take profit';
    }

    const pointsLabel = pipInfo.symbolType === 'index' ? 'points' : 'pips';
    const message = `${emoji} ${statusText}: ${trade.symbol} ${trade.direction.toUpperCase()} (${timeOpen}m) | Price: ${formatCurrencyPrice(trade.symbol, currentPrice)} | P&L: ${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)} (${pips >= 0 ? '+' : ''}${pips.toFixed(1)} ${pointsLabel})`;

    try {
      await SystemTableRPCWrapper.createGoalAIConversation(
        this.config.userId,
        this.activeSession!,
        'ai',
        message,
        0,
        'gpt-4',
        {
          context: {
            trade_id: trade.id,
            time_open: timeOpen,
            current_pnl: pnl,
            current_price: currentPrice,
            entry_price: trade.entryPrice,
            stop_loss: trade.stopLoss,
            take_profit: trade.takeProfit,
            pnl,
            pips,
            distance_to_tp: distanceToTP,
            distance_to_sl: distanceToSL
          },
          sentiment
        }
      );
    } catch (error) {
      console.error('[Goal Live Engine] Failed to log trade monitoring conversation:', error);
    }
  }

  /**
   * Calculate historical ATR for goal feasibility analysis
   * Returns median ATR from last 20 candles for stable baseline
   */
  private async calculateHistoricalATR(symbol: string): Promise<{ typicalATR: number; dailyATR: number }> {
    try {
      // âœ… PHASE 2: Use MarketDataService as SSOT
      const marketDataService = MarketDataService.getInstance();
      const candles = await marketDataService.getCandles(symbol, '15m', 20);

      if (!candles || candles.length < 10) {
        const pipInfo = getCurrencyPipInfo(symbol);
        const fallbackATR = pipInfo.pipValue * 10;
        return { typicalATR: fallbackATR, dailyATR: fallbackATR * 24 };
      }

      const atrValues = candles.map(c => Math.max(
        Math.abs(c.high - c.low),
        Math.abs(c.high - c.close),
        Math.abs(c.low - c.close)
      ));

      atrValues.sort((a, b) => a - b);
      const medianATR = atrValues[Math.floor(atrValues.length / 2)];
      const dailyATR = medianATR * 24;

      return { typicalATR: medianATR, dailyATR };
    } catch (error) {
      console.error(`[Historical ATR] Error calculating for ${symbol}:`, error);
      const pipInfo = getCurrencyPipInfo(symbol);
      const fallbackATR = pipInfo.pipValue * 10;
      return { typicalATR: fallbackATR, dailyATR: fallbackATR * 24 };
    }
  }

  /**
   * Monitor open positions only without scanning for new trades
   * Used when max trades reached to save tokens/credits
   *
   * CRITICAL FIX: Fetches candles for ALL symbols with open positions
   */
  private async monitorOpenPositionsOnly(): Promise<void> {
    // ðŸ” DEFENSIVE: Log memory state for diagnostics

    // ðŸš¨ CRITICAL: Sync with database to prevent memory loss
    const { data: dbPositions, error: dbError } = await supabase
      .from('goal_session_trades')
      .select('id, symbol, direction, entry_price, stop_loss, take_profit, position_size, status, opened_at, created_at')
      .eq('goal_session_id', this.activeSession!)
      .eq('status', 'open');

    if (dbError) {
      return;
    }

    const dbOpenCount = dbPositions?.length || 0;

    // ðŸš¨ CRITICAL: If database has positions but memory doesn't, resync!
    if (dbOpenCount > 0 && this.openTrades.length === 0) {

      // Reconstruct openTrades from database
      this.openTrades = dbPositions.map(pos => ({
        id: pos.id,
        symbol: pos.symbol,
        direction: pos.direction as 'buy' | 'sell',
        entryPrice: pos.entry_price,
        entryTime: new Date(pos.opened_at || pos.created_at),
        stopLoss: pos.stop_loss,
        takeProfit: pos.take_profit,
        positionSize: pos.position_size,
        outcome: 'open' as const,
        confidence: 0, // Unknown
        reasoning: 'Resynced from database',
        triggerType: 'resync',
        maxHoldMinutes: 240,
        pnl: 0
      }));

    }

    // CRITICAL: If no open positions after resync, exit immediately (don't block scanning)
    if (this.openTrades.length === 0) {
      this.monitoringModeMessageSent = false; // Reset flag to allow normal operation
      return;
    }

    // Send status update to UI on first call to monitoring mode
    // CRITICAL: Only send message if there are ACTUALLY open positions after resync
    if (!this.monitoringModeMessageSent && this.openTrades.length > 0) {
      await this.sendAIMessage(
        `ðŸ‘ï¸ Position Monitoring Active\n\n` +
        `Max trades (${this.config.maxConcurrentTrades}) reached - scanning paused to preserve credits.\n\n` +
        `Currently monitoring ${this.openTrades.length} open position(s). Will resume scanning after positions close.`
      );
      this.monitoringModeMessageSent = true;
    }

    // ðŸš¨ CRITICAL FIX: Get unique symbols from ACTUAL open trades, not config
    const tradeSymbols = [...new Set(this.openTrades.map(t => t.symbol))];

    if (tradeSymbols.length === 0) {
      this.monitoringModeMessageSent = false;
      return;
    }

    const dbTimeframe = normalizeTimeframeToDb(this.config.timeframe);

    // âœ… PHASE 2: Use MarketDataService as SSOT
    const marketDataService = MarketDataService.getInstance();

    // Fetch latest candle for each symbol with open positions
    for (const symbol of tradeSymbols) {
      const candles = await marketDataService.getCandles(symbol, dbTimeframe, 10);

      if (!candles || candles.length === 0) {
        continue;
      }

      const latestCandle = candles[0];

      // Update trades for this symbol only
      const tradesForSymbol = this.openTrades.filter(t => t.symbol === symbol);
      for (const trade of tradesForSymbol) {
        const updatedTrades = eventBasedLLMEngine.updateOpenTrades([trade], latestCandle);

        // ðŸš¨ DEFENSIVE: Check for undefined before accessing properties
        if (!updatedTrades || updatedTrades.length === 0) {
          continue;
        }

        const updatedTrade = updatedTrades[0];
        if (!updatedTrade) {
          continue;
        }

        if (updatedTrade.outcome !== 'open') {

          // Update in main array
          const idx = this.openTrades.findIndex(t => t.id === trade.id);
          if (idx !== -1) {
            this.openTrades[idx] = updatedTrade;
          }
        }
      }
    }

    // Handle closed trades
    const closedTrades = this.openTrades.filter(t => t.outcome !== 'open');
    for (const trade of closedTrades) {
      await this.handleTradeClosure(trade);
    }
    this.openTrades = this.openTrades.filter(t => t.outcome === 'open');

    // ðŸš¨ CRITICAL FIX: Only reset monitoring flag if BOTH memory AND database confirm zero positions
    if (this.openTrades.length === 0) {
      // Double-check database before resetting
      const { data: finalCheck } = await supabase
        .from('goal_session_trades')
        .select('id', { count: 'exact', head: true })
        .eq('goal_session_id', this.activeSession!)
        .eq('status', 'open');

      const dbStillHasPositions = (finalCheck as any)?.count > 0;

      if (dbStillHasPositions) {
      } else {
        this.monitoringModeMessageSent = false;
      }
    }

    // Update progress after trade closures
    await this.updateGoalProgress();

    logger.debug(LogCategory.AI_TRADING, `Monitoring ${this.openTrades.length} open trades...`);
  }

  /**
   * Update goal session progress tracking
   * Updates progress bar and profit tracking in real-time
   */
  private async updateGoalProgress(): Promise<void> {
    if (!this.activeSession || !this.config) return;

    try {
      // Calculate total P&L from closed trades
      const { data: closedTrades } = await supabase
        .from('goal_session_trades')
        .select('profit_loss')
        .eq('goal_session_id', this.activeSession)
        .in('status', ['closed', 'win', 'loss']);

      const totalProfit = closedTrades?.reduce((sum, t) => sum + (parseFloat(t.profit_loss) || 0), 0) || 0;

      // Get goal target
      const { data: session } = await supabase
        .from('goal_sessions')
        .select('target_value')
        .eq('id', this.activeSession)
        .single();

      const targetAmount = parseFloat(session?.target_value || '0');
      const progressPercent = targetAmount > 0 ? (totalProfit / targetAmount) * 100 : 0;

      // Update goal_sessions with current progress
      await supabase
        .from('goal_sessions')
        .update({
          current_progress: totalProfit,
          progress_percentage: Math.min(progressPercent, 100)
        })
        .eq('id', this.activeSession);

      logger.debug(LogCategory.AI_TRADING, `Progress: $${totalProfit.toFixed(2)} / $${targetAmount.toFixed(2)} (${progressPercent.toFixed(1)}%)`);

    } catch (error) {
      console.error('[Progress Update] Error:', error);
    }
  }
}

export const goalSessionLiveEngine = new GoalSessionLiveEngine();
