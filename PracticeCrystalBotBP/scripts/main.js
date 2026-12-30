// Crystal PvP Bot — Main Entry Point
// This file registers events and runs the main tick loop.
// All logic is imported from modular files.

import {
  system, world, BOT_TYPE, BOT_READY_TAG,
  CommandPermissionLevel, CustomCommandParamType, getIntroMessage,
  EnchantmentTypes,
} from "./constants.js";
import {
  blockCache, globalTick, incrementGlobalTick,
  introShown, pendingSpawnRequests, botConfigs, runtimeState,
  trackedBots, trackedBotMetaById, trackedBotIdByUid, clearCaches,
  globalSettings,
} from "./state.js";
import {
  getAllBots, getAllPlayers, getPlayerByName, getPlayersInDimension, findNearestTarget,
  getBotUid, getBotLabel, isEntityUsable, isSpawnProtected,
  formatError, logSystem, logBotEvent, appendPersistentDebugLog,
  debugLog, flushDebugLogIfDirty, loadDebugLogBuffer,
  dumpPersistentDebugLog, clearPersistentDebugLog,
  trackBot, untrackBot, updateTrackedBotMeta,
  matchPendingSpawnRequest, patchGetCurrentHealthValue, patchGetMaxHealthValue,
  broadcastDeathMessage, distance, shortId,
  formatLocation, summarizeNearbyPlayers, summarizeNearbyBots,
  describeBlockContext, scheduleBotProbe,
  isLocationInsideBotBoundary,
} from "./utils.js";
import {
  loadConfigs, loadGlobalSettings, getRuntime, materializeConfig,
  persistBotConfig, patchApplyDifficultyPreset, getDefaultBotDisplayName,
  normalizeGlobalSettings, saveConfigs,
} from "./config.js";
import {
  ensureBotInitialized, ensureBotEquipmentIntegrity,
  syncBotLoadout, handleTotemSafety, applyArmorDerivedEffects,
  patchSyncVisualEquipmentSlots, patchShouldEmergencyPopTotem,
  tryPopTotem, selectBestSword, ensureAutoTotem,
} from "./inventory.js";
import {
  handleSwordCombo, handleCrystalCombo, handleAnchorCombo,
  chooseBestExplosiveAction, handleSimThreatDefense, handleSimCrossbowAttack, handleSimShieldGuard, handleAxeShieldBreak,
  handleBowAttack, handleElytraMaceDive, handleBedCombo, noteTargetHurt,
  abortElytraMaceDive, handleAirborneTargetLandingTrap,
  applySlowFallingOnArrowHit, isTargetSlowFallingHighUp,
} from "./combat.js";
import { trySurroundTarget } from "./tactics.js";
import { registerChainSpeedTracking, sendChainStats } from "./chain_speed.js";
import {
  handleMovement, handlePearlMove, handleGoldenAppleBuff,
  enforceBotBoundary, handleEnemyPearlIntercept,
} from "./movement.js";
import { isSimBot, scheduleDespawn } from "./sim_port.js";
import {
  openRootMenu, openSettingsForm, spawnBotForPlayer, spawnBotWithPreset,
  removeOwnedBots, createPlayerCommandHandler,
  setSupplyChestForNearestBot, clearSupplyChestForNearestBot,
} from "./ui.js";

// ── Tick Bot Loop ──
function tickBots() {
  incrementGlobalTick();
  clearCaches();

  const allBots = getAllBots();
  for (const bot of allBots) {
    if (!isEntityUsable(bot, BOT_TYPE)) continue;

    // Sim死亡検出: entityDieがSimに発火しない環境向けのフェイルセーフ
    const hp = patchGetCurrentHealthValue(bot);
    if (Number.isFinite(hp) && hp <= 0) {
      const deadUid = getBotUid(bot);
      if (deadUid) {
        broadcastDeathMessage(bot);
        delete botConfigs[deadUid];
        runtimeState.delete(deadUid);
        trackedBotIdByUid.delete(deadUid);
        try { trackedBotMetaById.delete(bot.id); } catch {}
      }
      untrackBot(bot);
      try { saveConfigs(); } catch {}
      try { scheduleDespawn(bot); } catch {}
      continue;
    }

    const config = ensureBotInitialized(bot);
    if (!config) continue;
    const uid = config.uid;
    const runtime = getRuntime(uid);

    try {
      // [0.9.3] bot.id は負の巨大数で、% の結果が負になると条件が永遠に成立せず
      // プローブが一度も出ない個体があったため abs を取る。
      if (globalTick % 30 === (Math.abs(Number(bot.id ?? 0)) % 30)) {
        const probeInside = isLocationInsideBotBoundary(bot.location);
        appendPersistentDebugLog("probe", `${config.displayName}: sim=${isSimBot(bot)} en=${config.enabled} cfg=${runtime.isConfiguring} prot=${isSpawnProtected(uid)} inside=${probeInside} tInterval=${config.tickInterval} loc=${Number(bot.location?.x ?? 0).toFixed(1)},${Number(bot.location?.y ?? 0).toFixed(1)},${Number(bot.location?.z ?? 0).toFixed(1)}`);
      }
    } catch {}

    // [0.9.2] Bot単位の例外隔離: 1体のエラーでtickBots全体（他Bot・残り処理）が
    // 止まらないよう、以降の処理をこのtryで包む。エラー処理はhandleBotTickError。
    try {

    // Skip if tickInterval says so
    if (config.tickInterval > 1 && globalTick % config.tickInterval !== 0) continue;

    // ── Boundary enforcement ──
    // NOTE: Run AFTER isConfiguring/isSpawnProtected so we don't teleport
    // the bot while the player is opening the settings UI or while spawn
    // protection is still active. Running this first caused the bot to
    // rubber-band every tick when fighting near the boundary edge.
    const gs = normalizeGlobalSettings(globalSettings || {});

    // [0.7.1] 前段の処理中に無効化されたBotを再検証（tickBots の 'location' 例外防止）
    try { void bot.location; } catch { untrackBot(bot); continue; }

    // Skip if configuring (and make invincible)
    if (runtime.isConfiguring) {
      try { bot.addEffect("resistance", 10, { amplifier: 255, showParticles: false }); } catch {}
      try { bot.addEffect("fire_resistance", 10, { amplifier: 255, showParticles: false }); } catch {}
      continue;
    }

    // Skip if disabled
    if (!config.enabled) {
      ensureBotEquipmentIntegrity(bot, config);
      continue;
    }

    // Spawn protection
    if (isSpawnProtected(uid)) {
      ensureBotEquipmentIntegrity(bot, config);
      patchSyncVisualEquipmentSlots(bot);
      continue;
    }

    // ── Boundary enforcement ──
    // Pull the bot back inside the boundary BEFORE target lookup. This must
    // run even when the bot has no target yet, otherwise a bot summoned
    // outside the boundary with no players nearby would be stuck forever.
    // We already skipped configuring / disabled / spawn-protected above.
    if (gs.boundaryEnabled && !isLocationInsideBotBoundary(bot.location)) {
      enforceBotBoundary(bot, config);
      continue;
    }

    // Staggered Target Finding
    // On the very first tick (staggerOffset just assigned), or whenever we
    // don't have a cached target yet, force a lookup so the bot recognizes
    // enemies immediately after spawn instead of waiting up to 3 ticks.
    if (runtime.staggerOffset === undefined) runtime.staggerOffset = Math.floor(Math.random() * 3);
    // [0.9.2] キャッシュが無い/無効(除去済み)なら即座に再取得する。旧実装は3tick毎の
    // 定期更新だけだったため、相手Botを削除した直後の1〜2tickで無効エンティティへ
    // アクセスしてtickBotsが停止 →「フリーズ」の原因になっていた。
    if (!isEntityUsable(runtime.cachedTarget) || globalTick % 3 === runtime.staggerOffset) {
      runtime.cachedTarget = findNearestTarget(bot);
    }
    const target = runtime.cachedTarget;
    if (target) {
      runtime.noTargetSinceTick = undefined;
      runtime.noTargetNoticeLogged = false;
    }

    if (!target) {
      ensureBotEquipmentIntegrity(bot, config);
      patchSyncVisualEquipmentSlots(bot);
      // [0.9.3] ターゲット不在が30秒続いたら1回だけ記録（「止まった」調査用）
      if (runtime.noTargetSinceTick === undefined) {
        runtime.noTargetSinceTick = globalTick;
        runtime.noTargetNoticeLogged = false;
      } else if (!runtime.noTargetNoticeLogged && globalTick - runtime.noTargetSinceTick >= 600) {
        runtime.noTargetNoticeLogged = true;
        try {
          appendPersistentDebugLog("movement", `${config.displayName ?? config.uid}: no target for 30s @${Number(bot.location?.x ?? 0).toFixed(0)},${Number(bot.location?.y ?? 0).toFixed(0)},${Number(bot.location?.z ?? 0).toFixed(0)}`);
        } catch {}
      }
      // [0.9.2] 完全な静止だと「固まった」と区別できないため、軽い待機動作を入れる
      handleIdleBehavior(bot, runtime);
      continue;
    }
    runtime.noTargetSinceTick = undefined;
    runtime.noTargetNoticeLogged = false;

    // Track health
    runtime.lastKnownHealth = patchGetCurrentHealthValue(bot);

    // Handle totem safety
    handleTotemSafety(bot, config);

    // Apply armor-derived effects
    if (globalTick % 6 === 0) applyArmorDerivedEffects(bot);

    // Golden apple buff
    handleGoldenAppleBuff(bot, config, target);

    // Sync loadout periodically
    if (globalTick % 40 === 0) {
      syncBotLoadout(bot, config, false);
      ensureBotEquipmentIntegrity(bot, config);
    }

    // Movement & Priority Actions (エリトラ滑空中は移動エンジンを止める)
    // [0.6.0] ダイブ・ウォッチドッグ: step() チェーンが途切れても state が残り続けて
    // 「動かない」状態になるのを防ぐ（5tick 進捗が無ければ強制終了して移動を再開）。
    const dashState = getRuntime(config.uid).elytraDashState;
    if (dashState?.active && globalTick - Number(dashState.lastStepTick ?? -9999) > 5) {
      try { abortElytraMaceDive(bot, config); } catch {}
    }

    // [0.8.0] 1. 相手が盾を構えていたら、エリトラメイス中でも爆破ターン中でも即座に斧で殴って盾を割る！
    handleAxeShieldBreak(bot, target, config);

    // [0.8.0] 2. 相手が飛ばしたエンパを追従して着地点に先回り（徒歩移動より先に判定して即追従）
    if (!getRuntime(config.uid).elytraDashState?.active) {
      handleEnemyPearlIntercept(bot, target, config);
    }

    // [0.8.0] 3. 相手が上に飛んで行った場合、着地点を予測して先回り＋足元クリスタルコンボを設置
    if (!getRuntime(config.uid).elytraDashState?.active) {
      handleAirborneTargetLandingTrap(bot, target, config);
    }

    // [0.9.0/0.10.0] 4. エリトラ急降下:
    // (a) 相手が低速落下(Slow Falling)で上の方に浮いている時、または
    // (b) 距離が十分に開いており(14ブロック以上)、地下・閉所ではなく相手も爆発物を使っていない時に、
    // エリトラ＋メイス急降下で追撃する。
    // [0.9.2] 同tick中に目標が除去されている可能性を考慮した安全距離
    const distToTarget = isEntityUsable(target) ? distance(bot.location, target.location) : Infinity;
    const slowFallAerial = isEntityUsable(target) ? isTargetSlowFallingHighUp(bot, target) : false;
    if (!getRuntime(config.uid).elytraDashState?.active &&
        !getRuntime(config.uid).shieldGuardState?.active &&
        isEntityUsable(target) &&
        (slowFallAerial || distToTarget >= Math.max(14, Number(config.elytraDistance ?? 14)))) {
      handleElytraMaceDive(bot, target, config);
    }

    const diving = Boolean(getRuntime(config.uid).elytraDashState?.active);
    if (!diving) handleMovement(bot, target, config);

    if (!diving) {
      // [P1] エリトラ急降下中は移動・パール・防御設置・シールドガードを全停止。
      // 急降下本体の step() チェーンだけが走る（旧混線: 空中で剣/パール/防御設置が割り込み）。
      // Pearl move
      handlePearlMove(bot, target, config);

      // Defense (inbound projectiles / hostile explosives)
      void handleSimThreatDefense(bot, target, config).catch(() => {});

      // Shield Guard (raise against inbound projectile)
      void handleSimShieldGuard(bot, target, config);
    }

    // Combat
    const guardActive = Boolean(getRuntime(config.uid).shieldGuardState?.active);
    if (!diving && !guardActive) {
      const explosiveAction = chooseBestExplosiveAction(bot, target, config);
      if (explosiveAction) {
        if (explosiveAction.type === "anchor") {
          handleAnchorCombo(bot, target, config, explosiveAction.candidate);
        } else if (explosiveAction.type === "bed") {
          // [B-5] ベッド爆弾（ネザー/ジ・エンド限定）
          handleBedCombo(bot, target, config, explosiveAction.candidate);
        } else {
          handleCrystalCombo(bot, target, config, explosiveAction.candidate);
        }
        // 爆発ターン中も盾割りは同時実行するが、剣コンボはクリスタル/アンカーの持ち物を上書きしないよう
        // 爆発シーケンスが走っていない瞬間のみ実行する（行動と持ち物の不一致を防止）
        handleAxeShieldBreak(bot, target, config);
        if (!getRuntime(config.uid).pendingCrystal && !getRuntime(config.uid).pendingAnchor && !getRuntime(config.uid).pendingBed) {
          handleSwordCombo(bot, target, config);
        }
      } else {
        // [B-3] サラウンド: config.surroundTactic が ON の時のみ実行 (/bot hard では OFF)
        trySurroundTarget(bot, target, config);
        // 相手が盾を構えていたら斧で破解(5秒無効化 → クロスボウも再開)
        handleAxeShieldBreak(bot, target, config);
        // [v0.9.0] エリトラ+メイス急降下（遠距離・地上オープン空間のみ）
        handleElytraMaceDive(bot, target, config);
        // 低速落下の矢を撃つ(相手に低速落下が付いていない時のみ)
        handleBowAttack(bot, target, config);
        if (!getRuntime(config.uid).pendingRangedDraw) {
          handleSwordCombo(bot, target, config);
        }
        void handleSimCrossbowAttack(bot, target, config);
      }
    }

    // Visual sync
    patchSyncVisualEquipmentSlots(bot);
    } catch (error) {
      // [0.9.2] Bot単位の例外隔離（1体のエラーで他Bot・同tick全体を巻き込まない）
      handleBotTickError(bot, config, runtime, error);
    }
  }

  // Flush debug log at end of tick
  flushDebugLogIfDirty();
}

// [0.9.2] ノーターゲット時の待機動作: 周囲の見回し＋まれにその場ジャンプ。
// 「生きている（固まっていない）」を目視できるようにするのが目的（戦闘・移動には干渉しない）。
function handleIdleBehavior(bot, runtime) {
  try {
    if (globalTick >= Number(runtime.nextIdleLookTick ?? 0)) {
      runtime.nextIdleLookTick = globalTick + 60 + Math.floor(Math.random() * 80);
      const yaw = Math.floor(Math.random() * 360) - 180;
      const pitch = Math.floor(Math.random() * 12);
      try { bot.setRotation({ x: pitch, y: yaw }); } catch {}
    }
    if (globalTick >= Number(runtime.nextIdleJumpTick ?? 0)) {
      runtime.nextIdleJumpTick = globalTick + 120 + Math.floor(Math.random() * 160);
      if (Math.random() < 0.25) {
        try { bot.jump?.(); } catch {}
      }
    }
  } catch {}
}

// [0.9.2] Bot単位の例外ハンドラ。
// ・同一Botで連続して失敗している間は記録を間引く（毎tickスパム防止）
// ・一定回数連続で失敗したら一時状態（ターゲット/各pending/エリトラ等）を
//   リセットして通常動作への復帰を試みる
function handleBotTickError(bot, config, runtime, error) {
  try {
    const consecutive = globalTick - Number(runtime.lastErrorTick ?? -9999) <= 2;
    runtime.errorStreak = consecutive ? Number(runtime.errorStreak ?? 0) + 1 : 1;
    runtime.lastErrorTick = globalTick;
    const streak = runtime.errorStreak;
    const label = config?.displayName ?? config?.uid ?? "?";
    if (streak <= 3 || streak % 50 === 0) {
      logSystem(`tickBots error[${label}] x${streak}: ${formatError(error)}`);
    }
    if (streak >= 8) {
      runtime.cachedTarget = undefined;
      runtime.pendingCrystal = undefined;
      runtime.pendingAnchor = undefined;
      runtime.pendingBed = undefined;
      runtime.pendingRangedDraw = false;
      runtime.pendingPearlToken = "";
      try { if (runtime.shieldGuardState) runtime.shieldGuardState.active = false; } catch {}
      try { abortElytraMaceDive(bot, config); } catch {}
      if (streak === 8) {
        logSystem(`tickBots: [${label}] 連続エラーのため内部状態をリセットして復帰を試みます`);
      }
    }
  } catch {}
}

// [0.9.2] 除去/死亡したBotエンティティの安全判定（プロパティ参照は必ずtry内で行う）
function isBotEntitySafe(entity) {
  try { if (isSimBot(entity)) return true; } catch {}
  try { return entity.typeId === BOT_TYPE; } catch {}
  return false;
}

// [0.9.2] 消えたエンティティを掴んでいる可能性がある全Botのキャッシュをクリアする。
// （相手Botを途中で消した際、残ったBotが削除済みエンティティを参照し続けるのを防ぐ）
function invalidateBotCachesReferencing(entity) {
  let id;
  try { id = entity?.id; } catch {}
  if (!id) return;
  for (const runtime of runtimeState.values()) {
    try { if (runtime?.cachedTarget && runtime.cachedTarget.id === id) runtime.cachedTarget = undefined; } catch {}
    try {
      for (const key of ["pendingCrystal", "pendingAnchor", "pendingBed"]) {
        const pending = runtime?.[key];
        try { if (pending?.targetEntity && pending.targetEntity.id === id) pending.targetEntity = undefined; } catch {}
      }
    } catch {}
  }
}

// ── Event Handlers ──
function onEntitySpawn(event) {
  const entity = event.entity;
  if (entity?.typeId !== BOT_TYPE) return;
  const request = matchPendingSpawnRequest(entity);
  let config = ensureBotInitialized(entity, request?.playerName ? { name: request.playerName } : undefined);
  if (config) {
    // プリセット指定あり → 設定を即適用
    if (request?.presetName) {
      const presetApplied = patchApplyDifficultyPreset(config, request.presetName);
      // インベントリモードも上書き
      const merged = { ...presetApplied, inventoryMode: request.inventoryMode ?? presetApplied.inventoryMode };
      config = persistBotConfig(entity, merged);
      entity.nameTag = config.displayName || getDefaultBotDisplayName(config.uid);
    }
    trackBot(entity);
    updateTrackedBotMeta(entity, { uid: config.uid });
    logBotEvent(entity, `spawned preset=${request?.presetName ?? "none"}`);
    if (request?.openSettingsAfterSpawn) {
      const owner = request?.playerName ? world.getAllPlayers().find(p => p && p.name === request.playerName) : undefined;
      if (owner) system.runTimeout(() => { void openSettingsForm(owner); }, 10);
    }
  }
}

function onEntityDie(event) {
  try {
    const entity = event?.deadEntity;
    if (!entity || !isBotEntitySafe(entity)) return;
    const uid = getBotUid(entity);
    if (uid) {
      broadcastDeathMessage(entity);
      delete botConfigs[uid];
      runtimeState.delete(uid);
      trackedBotIdByUid.delete(uid);
      try { trackedBotMetaById.delete(entity.id); } catch {}
      appendPersistentDebugLog("death", `bot ${uid} died`);
    }
    untrackBot(entity);
    invalidateBotCachesReferencing(entity);
  } catch (error) {
    logSystem(`onEntityDie error: ${formatError(error)}`);
  }
}

function onEntityHurt(event) {
  const entity = event.hurtEntity;
  // [B-4] 全エンティティの被弾tickを記録（i-frame明けジャスト起爆の判断用）
  noteTargetHurt(entity);
  // [0.8.0] 低速落下の矢がターゲットに命中した際のフォールバック（通常の矢は対象外）
  try {
    const cause = event.damageSource?.cause ?? "";
    const proj = event.damageSource?.damagingProjectile;
    const attacker = event.damageSource?.damagingEntity;
    if (entity && entity.typeId === "minecraft:player" && !isSimBot(entity)) {
      if (cause === "projectile" || proj?.typeId === "minecraft:arrow") {
        // Bot の低速落下の矢（pendingBowArrows 登録済み）だけを対象にする。
        // 通常の矢（プレイヤー/スケルトン/他アドオン）では低速落下を付与しない。
        applySlowFallingOnArrowHit(proj, entity, attacker, attacker ? botConfigs[getBotUid(attacker)] : undefined);
      }
    }
  } catch {}
  if ((entity?.typeId !== BOT_TYPE && !isSimBot(entity)) || !isEntityUsable(entity, BOT_TYPE)) return;
  const uid = getBotUid(entity);
  const config = botConfigs[uid];
  if (!config) return;
  const runtime = getRuntime(uid);
  const damage = Number(event.damage ?? 0);
  const remainingHealth = patchGetCurrentHealthValue(entity);
  const maxHealth = patchGetMaxHealthValue(entity);
  const cause = event.damageSource?.cause ?? "unknown";
  let srcId = "?";
  try { srcId = `${event.damageSource?.damagingEntity?.typeId ?? "?"}`; } catch {}
  // [0.7.0] 永続デバッグログ (/pvpbot:debugdump) には常に被弾イベントを残す（チャット溢れなしに原因特定可能）
  appendPersistentDebugLog("health", `${config.displayName || uid}: hurt dmg=${damage.toFixed(1)} hp=${remainingHealth.toFixed(1)}/${maxHealth.toFixed(1)} cause=${cause} src=${srcId}`);
  if (config.debug?.health) {
    debugLog(entity, config, "health", `被ダメージ=${damage.toFixed(1)} 残HP=${remainingHealth.toFixed(1)}/${maxHealth.toFixed(1)} cause=${cause} src=${srcId}`, true);
  }
  if (config.autoTotem &&
      globalTick > (runtime.totemShieldUntilTick ?? -9999) &&
      patchShouldEmergencyPopTotem(entity, damage, cause)) {
    tryPopTotem(entity, config, `damage=${damage}`);
  }
  runtime.lastKnownHealth = remainingHealth;
}

function onEntityRemove(event) {
  try {
    const entity = event?.removedEntity;
    if (!entity || !isBotEntitySafe(entity)) return;
    untrackBot(entity);
    // [0.9.2] 消えたBotを参照している他Botのキャッシュを即クリア（残存ボットのフリーズ防止）
    invalidateBotCachesReferencing(entity);
  } catch (error) {
    logSystem(`onEntityRemove error: ${formatError(error)}`);
  }
}

function onPlayerSpawn(event) {
  const player = event.player;
  if (!player || isSimBot(player)) return;
  if (!introShown.has(player.name)) {
    introShown.add(player.name);
    try { player.sendMessage(getIntroMessage()); } catch {}
  }
}

// ── Startup ──
// Register commands via system.beforeEvents.startup (must happen before world load)
try {
  system.beforeEvents.startup.subscribe((event) => {
    const commands = [
      {
        // NOTE: an un-namespaced "bot" command cannot be registered on current
        // engines (registration fails with NoNamespace). /bot keeps working via
        // the engine-generated alias for pvpbot:bot below.
        name: "pvpbot:bot",
        description: "Crystal PvP Bot のメニューを開きます。プリセット名を指定すると即召喚します。",
        optionalParameters: [{ name: "preset", type: CustomCommandParamType ? CustomCommandParamType.String : 0 }],
        handler: (player, presetArg) => {
          const preset = presetArg?.value ?? presetArg;
          if (preset && typeof preset === "string" && preset.trim()) {
            spawnBotWithPreset(player, preset.trim());
          } else {
            openRootMenu(player);
          }
        },
      },
      {
        name: "pvpbot:spawn",
        description: "Crystal PvP Bot を召喚します。プリセット名を指定可能。",
        optionalParameters: [{ name: "preset", type: CustomCommandParamType ? CustomCommandParamType.String : 0 }],
        handler: (player, presetArg) => {
          const preset = presetArg?.value ?? presetArg;
          if (preset && typeof preset === "string" && preset.trim()) {
            spawnBotWithPreset(player, preset.trim());
          } else {
            spawnBotForPlayer(player);
          }
        },
      },
      {
        name: "pvpbot:easy",
        description: "Easy プリセットで Bot を即召喚 (インベントリ: 無限)",
        handler: (player) => spawnBotWithPreset(player, "easy"),
      },
      {
        name: "pvpbot:normal",
        description: "Normal プリセットで Bot を即召喚 (インベントリ: 無限)",
        handler: (player) => spawnBotWithPreset(player, "normal"),
      },
      {
        name: "pvpbot:hard",
        description: "Hard プリセットで Bot を即召喚 (インベントリ: 無限)",
        handler: (player) => spawnBotWithPreset(player, "hard"),
      },
      {
        name: "pvpbot:setsupplychest",
        description: "視線先のチェストを近くの Bot の供給元に設定します",
        handler: (player) => setSupplyChestForNearestBot(player),
      },
      {
        name: "pvpbot:clearsupplychest",
        description: "近くの Bot の供給チェスト設定を解除します",
        handler: (player) => clearSupplyChestForNearestBot(player),
      },
      {
        name: "pvpbot:remove",
        description: "所有している Crystal PvP Bot を削除します",
        handler: (player) => removeOwnedBots(player),
      },
      {
        name: "pvpbot:debugdump",
        description: "保存されたデバッグログを表示します",
        handler: (player) => dumpPersistentDebugLog(player),
      },
      {
        name: "pvpbot:debugclear",
        description: "保存されたデバッグログを消去します",
        handler: (player) => clearPersistentDebugLog(player),
      },
      {
        name: "pvpbot:chainstats",
        description: "チェーン速度 (設置→起爆) の計測履歴を表示します [D-1]",
        handler: (player) => sendChainStats(player),
      },
    ];
    console.warn(`[PvPBot] Registering ${commands.length} commands...`);
    for (const command of commands) {
      try {
        const cmdDef = {
          name: command.name,
          description: command.description,
          permissionLevel: CommandPermissionLevel.Any,
          cheatsRequired: false,
        };
        if (command.optionalParameters) {
          cmdDef.optionalParameters = command.optionalParameters;
        }
        event.customCommandRegistry.registerCommand(
          cmdDef,
          createPlayerCommandHandler(command.handler),
        );
        console.warn(`[PvPBot] Registered: ${command.name}`);
      } catch (error) {
        console.warn(
          `[PvPBot] command registration failed (${command.name}): ${formatError(error)}`,
        );
      }
    }
    console.warn(`[PvPBot] Command registration complete.`);
  });
} catch (error) {
  console.warn(`[PvPBot] startup subscribe failed: ${formatError(error)}`);
}

// Register event handlers
world.afterEvents.entitySpawn.subscribe(onEntitySpawn);
try { world.afterEvents.entityDie.subscribe(onEntityDie); } catch {}
try { world.afterEvents.entityHurt.subscribe(onEntityHurt); } catch {}
try {
  if (world.afterEvents.entityRemove) {
    world.afterEvents.entityRemove.subscribe(onEntityRemove);
  }
} catch {}
try {
  world.afterEvents.playerSpawn.subscribe((event) => {
    // [0.5.6] SimBot のスポーンは player=undefined で届く（現行エンジン）
    if (!event.player || isSimBot(event.player)) return;
    system.runTimeout(() => {
      if (introShown.has(event.player.name)) return;
      introShown.add(event.player.name);
      event.player.sendMessage(getIntroMessage());
    }, 5);
  });
} catch (error) {
  console.warn(`[PvPBot] playerSpawn subscribe failed: ${formatError(error)}`);
}

// ── P1 エンチャント識別子自己診断 (T0-2) ──
// Wind Burst / Density / Breach 等がこの環境のレジストリに存在するかを検査し、
// 永続デバッグログ (/pvpbot:debugdump) に記録する。欠けている場合は
// applyEnchantments 側の未知IDスキップでフォールバックされる。
try {
  system.runTimeout(() => {
    try {
      const enchantIds = [
        "minecraft:wind_burst", "minecraft:density", "minecraft:breach",
        "minecraft:unbreaking", "minecraft:mending",
        "minecraft:impaling", "minecraft:fire_aspect", "minecraft:sharpness",
        "minecraft:efficiency", "minecraft:knockback",
      ];
      const results = enchantIds.map((id) => {
        let ok = false;
        try { ok = !!EnchantmentTypes.get(id); } catch {}
        return `${id.replace("minecraft:", "")}=${ok ? "ok" : "missing"}`;
      });
      appendPersistentDebugLog("debug", `[P1][T0-2] EnchantmentTypes self-check: ${results.join(" ")}`);
    } catch (error) {
      appendPersistentDebugLog("debug", `[P1][T0-2] enchant self-check failed: ${formatError(error)}`);
    }
  }, 20);
} catch {}

// Deferred initialization (after world is ready)
system.run(() => {
  try {
    loadDebugLogBuffer();
    loadConfigs();
    loadGlobalSettings();
    // [D-1] チェーン速度計測の開始（黒曜石→クリスタル→起爆のms計測）
    try { registerChainSpeedTracking(); } catch (error) { console.warn(`[PvPBot] chain tracking failed: ${formatError(error)}`); }
    logSystem("PvPBot startup complete");

    // Start main tick loop
    system.runInterval(() => {
      try { tickBots(); } catch (error) { logSystem(`tickBots error: ${formatError(error)}`); }
    }, 1);

    // Show intro to already-online players
    system.runTimeout(() => {
      for (const player of getAllPlayers()) {
        if (introShown.has(player.name)) continue;
        introShown.add(player.name);
        player.sendMessage(getIntroMessage());
      }
    }, 10);
  } catch (error) {
    console.warn(`[PvPBot] boot failed: ${formatError(error)}`);
  }
});