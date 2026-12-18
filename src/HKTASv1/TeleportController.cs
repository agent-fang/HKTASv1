using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Text;
using GlobalEnums;
using UnityEngine;

namespace HKTASv1
{
    public static class TeleportController
    {
        private enum TeleportMode
        {
            Gate = 0,
            Respawn = 1,
            Pos = 2
        }

        private sealed class TeleportSpec
        {
            public string Key;
            public string SceneName;
            public TeleportMode Mode;
            public string GateName;
            public GatePosition? LeaveDirection;
            public string MarkerName;
            public int RespawnType;
            public bool HasFacing;
            public bool FacingRight;
            public bool PersistRespawn;
            public float PosX;
            public float PosY;
            public bool SnapToGround;
            public string RefGate;
            public bool Fade = true;
            public bool CleanHero;
            public string RawValue;

            public TeleportSpec CloneWithClean(string keyOverride)
            {
                return new TeleportSpec
                {
                    Key = keyOverride,
                    SceneName = SceneName,
                    Mode = Mode,
                    GateName = GateName,
                    LeaveDirection = LeaveDirection,
                    MarkerName = MarkerName,
                    RespawnType = RespawnType,
                    HasFacing = HasFacing,
                    FacingRight = FacingRight,
                    PersistRespawn = PersistRespawn,
                    PosX = PosX,
                    PosY = PosY,
                    SnapToGround = SnapToGround,
                    RefGate = RefGate,
                    Fade = Fade,
                    CleanHero = true,
                    RawValue = RawValue + ":clean"
                };
            }
        }

        private sealed class SavedRespawnState
        {
            public string Scene;
            public string Marker;
            public int Type;
            public bool FacingRight;
            public bool AtBench;
        }

        private const int PhaseWaitRelease = -1;
        private const int PhaseIdle = 0;
        private const int PhaseEnter = 1;
        private const int PhaseTpPayload = 2;
        private const int PhaseTpExit = 3;
        private const int PhaseRngOp = 4;
        private const int PhaseRngBits = 5;
        private const int PhaseRngExit = 6;
        private const int PhaseTpBits = 7;
        private const int PhaseTpIdxExit = 8;

        private const int RequiredFrames = 3;
        private const int MaxRngBits = 24;
        private const int MaxTpIndexBits = 16;

        private static bool _teleportEnabled;
        private static bool _rngMutateEnabled;
        private static bool _commandActive;
        private static readonly Dictionary<string, TeleportSpec> KvTable =
            new Dictionary<string, TeleportSpec>(StringComparer.OrdinalIgnoreCase);
        private static readonly List<string> Queue = new List<string>();
        private static int _queueIndex;

        private static int _phase = PhaseIdle;
        private static int _count;
        private static uint _rngBits;
        private static int _rngBitCount;
        private static uint _tpIndexBits;
        private static int _tpBitCount;

        private static TeleportSpec _pendingPosSpec;
        private static bool _pendingPosUseDreamGate;
        private static SavedRespawnState _pendingRestoreRespawn;
        private static bool _pendingCleanTransitionReset;

        public static void Initialize(ModConfig cfg)
        {
            _teleportEnabled = cfg != null && cfg.Enabled && cfg.TeleportEnabled;
            _rngMutateEnabled = cfg != null && cfg.Enabled && cfg.RngMutateEnabled;
            _commandActive = _teleportEnabled || _rngMutateEnabled;
            KvTable.Clear();
            Queue.Clear();
            _queueIndex = 0;
            _phase = PhaseIdle;
            _count = 0;
            _rngBits = 0;
            _rngBitCount = 0;
            _tpIndexBits = 0;
            _tpBitCount = 0;
            _pendingPosSpec = null;
            _pendingPosUseDreamGate = false;
            _pendingRestoreRespawn = null;
            _pendingCleanTransitionReset = false;

            if (!_teleportEnabled)
                return;

            string kvPath = ResolveKvPath(cfg);
            if (!string.IsNullOrEmpty(kvPath) && File.Exists(kvPath))
            {
                LoadKvFile(kvPath);
            }
            else
            {
                EmitWarn("TELEPORT_INIT_NO_KV", "path=" + Sanitize(kvPath));
            }

            string queueSrc;
            string queueText = LoadQueueText(cfg, out queueSrc);
            if (!string.IsNullOrEmpty(queueText))
            {
                ParseTeleportBlock(queueText);
            }

            for (int i = 0; i < Queue.Count; i++)
            {
                string key = Queue[i];
                if (ResolveSpec(key) == null)
                {
                    EmitWarn(
                        "TELEPORT_INIT_UNKNOWN_KEY",
                        string.Format(CultureInfo.InvariantCulture, "idx={0} key={1}", i, Sanitize(key)));
                }
            }

            Bootstrap.WriteStdout(string.Format(
                CultureInfo.InvariantCulture,
                "[HKTAS:TELEPORT_INIT] enabled=1 kvCount={0} queueCount={1} kv={2} queueSrc={3}",
                KvTable.Count,
                Queue.Count,
                Sanitize(kvPath),
                Sanitize(queueSrc)), true);
        }

        // Hot-path: 4 managed boolean reads + 1 integer state transition, zero allocations.
        public static void Tick(int currentFrame)
        {
            if (!_commandActive)
                return;

            InputHandler ih = InputHandler.Instance;
            if (ih == null)
                return;
            HeroActions act = ih.inputActions;
            if (act == null)
                return;

            bool u = act.up != null && act.up.IsPressed;
            bool d = act.down != null && act.down.IsPressed;
            bool l = act.left != null && act.left.IsPressed;
            bool r = act.right != null && act.right.IsPressed;

            bool isUdlr = u && d && l && r;
            bool isUpOnly = u && !d && !l && !r;
            bool isDownOnly = !u && d && !l && !r;
            bool isLeftOnly = !u && !d && l && !r;
            bool isRightOnly = !u && !d && !l && r;

            switch (_phase)
            {
                case PhaseWaitRelease:
                    if (!isUdlr)
                    {
                        _phase = PhaseIdle;
                        _count = 0;
                    }
                    break;

                case PhaseIdle:
                    if (isUdlr)
                    {
                        _phase = PhaseEnter;
                        _count = 1;
                    }
                    break;

                case PhaseEnter:
                    if (isUdlr)
                    {
                        _count++;
                        if (_count > RequiredFrames)
                        {
                            _phase = PhaseWaitRelease;
                            _count = 0;
                        }
                    }
                    else if (_count == RequiredFrames && _teleportEnabled && isUpOnly)
                    {
                        _phase = PhaseTpPayload;
                        _count = 1;
                    }
                    else if (_count == RequiredFrames && _rngMutateEnabled && isDownOnly)
                    {
                        _phase = PhaseRngOp;
                        _count = 1;
                    }
                    else
                    {
                        _phase = PhaseIdle;
                        _count = 0;
                    }
                    break;

                case PhaseTpPayload:
                    if (isUpOnly)
                    {
                        _count++;
                        if (_count > RequiredFrames)
                        {
                            _phase = PhaseIdle;
                            _count = 0;
                        }
                    }
                    else if (_count == RequiredFrames && isUdlr)
                    {
                        _phase = PhaseTpExit;
                        _count = 1;
                    }
                    else if (_count == RequiredFrames && (isLeftOnly || isRightOnly))
                    {
                        _phase = PhaseTpBits;
                        _count = 0;
                        _tpBitCount = 1;
                        _tpIndexBits = isRightOnly ? 1U : 0U;
                    }
                    else if (isUdlr)
                    {
                        _phase = PhaseEnter;
                        _count = 1;
                    }
                    else
                    {
                        _phase = PhaseIdle;
                        _count = 0;
                    }
                    break;

                case PhaseTpExit:
                    if (isUdlr)
                    {
                        _count++;
                        if (_count == RequiredFrames)
                        {
                            _phase = PhaseWaitRelease;
                            _count = 0;
                            ExecuteNextTeleport(currentFrame);
                        }
                    }
                    else
                    {
                        _phase = PhaseIdle;
                        _count = 0;
                    }
                    break;

                case PhaseRngOp:
                    if (isDownOnly)
                    {
                        _count++;
                        if (_count > RequiredFrames)
                        {
                            _phase = PhaseIdle;
                            _count = 0;
                        }
                    }
                    else if (_count == RequiredFrames && (isLeftOnly || isRightOnly))
                    {
                        _phase = PhaseRngBits;
                        _count = 0;
                        _rngBitCount = 1;
                        _rngBits = isRightOnly ? 1U : 0U;
                    }
                    else if (isUdlr)
                    {
                        _phase = PhaseEnter;
                        _count = 1;
                    }
                    else
                    {
                        _phase = PhaseIdle;
                        _count = 0;
                    }
                    break;

                case PhaseRngBits:
                    if (isLeftOnly || isRightOnly)
                    {
                        if (_rngBitCount >= MaxRngBits)
                        {
                            EmitWarn(
                                "RNG_MUTATE_TOO_MANY_BITS",
                                string.Format(CultureInfo.InvariantCulture, "f={0} maxBits={1}", currentFrame, MaxRngBits));
                            _phase = PhaseIdle;
                            _count = 0;
                            _rngBitCount = 0;
                            _rngBits = 0;
                        }
                        else
                        {
                            if (isRightOnly)
                                _rngBits |= (1U << _rngBitCount);
                            _rngBitCount++;
                        }
                    }
                    else if (isUdlr)
                    {
                        _phase = PhaseRngExit;
                        _count = 1;
                    }
                    else
                    {
                        _phase = PhaseIdle;
                        _count = 0;
                        _rngBitCount = 0;
                        _rngBits = 0;
                    }
                    break;

                case PhaseRngExit:
                    if (isUdlr)
                    {
                        _count++;
                        if (_count == RequiredFrames)
                        {
                            uint steps = _rngBits;
                            int bc = _rngBitCount;
                            _phase = PhaseWaitRelease;
                            _count = 0;
                            _rngBitCount = 0;
                            _rngBits = 0;
                            DeterministicRng.MutateSteps(steps, bc, steps);
                        }
                    }
                    else
                    {
                        _phase = PhaseIdle;
                        _count = 0;
                        _rngBitCount = 0;
                        _rngBits = 0;
                    }
                    break;

                case PhaseTpBits:
                    if (isLeftOnly || isRightOnly)
                    {
                        if (_tpBitCount >= MaxTpIndexBits)
                        {
                            EmitWarn(
                                "TELEPORT_INDEX_TOO_MANY_BITS",
                                string.Format(CultureInfo.InvariantCulture, "f={0} maxBits={1}", currentFrame, MaxTpIndexBits));
                            _phase = PhaseIdle;
                            _count = 0;
                            _tpBitCount = 0;
                            _tpIndexBits = 0;
                        }
                        else
                        {
                            if (isRightOnly)
                                _tpIndexBits |= (1U << _tpBitCount);
                            _tpBitCount++;
                        }
                    }
                    else if (isUdlr)
                    {
                        _phase = PhaseTpIdxExit;
                        _count = 1;
                    }
                    else
                    {
                        _phase = PhaseIdle;
                        _count = 0;
                        _tpBitCount = 0;
                        _tpIndexBits = 0;
                    }
                    break;

                case PhaseTpIdxExit:
                    if (isUdlr)
                    {
                        _count++;
                        if (_count == RequiredFrames)
                        {
                            int targetIdx = (int)_tpIndexBits;
                            _phase = PhaseWaitRelease;
                            _count = 0;
                            _tpBitCount = 0;
                            _tpIndexBits = 0;
                            ExecuteTeleportAtIndex(currentFrame, targetIdx);
                        }
                    }
                    else
                    {
                        _phase = PhaseIdle;
                        _count = 0;
                        _tpBitCount = 0;
                        _tpIndexBits = 0;
                    }
                    break;
            }
        }

        private static void ExecuteNextTeleport(int currentFrame)
        {
            if (_queueIndex >= Queue.Count)
            {
                EmitWarn(
                    "TELEPORT_QUEUE_EXHAUSTED",
                    string.Format(CultureInfo.InvariantCulture, "f={0} idx={1} total={2}", currentFrame, _queueIndex, Queue.Count));
                return;
            }

            int idx = _queueIndex++;
            ExecuteTeleportAtIndex(currentFrame, idx);
        }

        private static void ExecuteTeleportAtIndex(int currentFrame, int idx)
        {
            if (idx < 0 || idx >= Queue.Count)
            {
                EmitWarn(
                    "TELEPORT_QUEUE_EXHAUSTED",
                    string.Format(CultureInfo.InvariantCulture, "f={0} idx={1} total={2}", currentFrame, idx, Queue.Count));
                return;
            }

            string key = Queue[idx];
            TeleportSpec spec = ResolveSpec(key);
            if (spec == null)
            {
                EmitWarn(
                    "TELEPORT_KEY_NOT_FOUND",
                    string.Format(CultureInfo.InvariantCulture, "f={0} idx={1} key={2}", currentFrame, idx, Sanitize(key)));
                return;
            }

            GameManager gm = GameManager.instance;
            if (gm == null)
            {
                EmitWarn(
                    "TELEPORT_NO_GAMEMANAGER",
                    string.Format(CultureInfo.InvariantCulture, "f={0} idx={1} key={2}", currentFrame, idx, Sanitize(key)));
                return;
            }

            bool sameScene = string.Equals(gm.sceneName, spec.SceneName, StringComparison.Ordinal);
            EmitRuntimeWarnings(currentFrame, idx, gm, spec);

            if (spec.CleanHero)
            {
                ApplyCleanHeroState(gm, spec);
                if (!sameScene)
                    _pendingCleanTransitionReset = true;
            }

            Bootstrap.WriteStdout(string.Format(
                CultureInfo.InvariantCulture,
                "[HKTAS:TELEPORT] f={0} idx={1} key={2} scene={3} mode={4} sameScene={5} clean={6} spec={7}",
                currentFrame,
                idx,
                Sanitize(spec.Key),
                Sanitize(spec.SceneName),
                spec.Mode,
                sameScene ? 1 : 0,
                spec.CleanHero ? 1 : 0,
                Sanitize(spec.RawValue)), true);

            switch (spec.Mode)
            {
                case TeleportMode.Gate:
                    ExecuteGateTeleport(gm, spec, sameScene);
                    break;
                case TeleportMode.Respawn:
                    ExecuteRespawnTeleport(gm, spec, sameScene);
                    break;
                case TeleportMode.Pos:
                    ExecutePosTeleport(gm, spec, sameScene);
                    break;
            }
        }

        private static void EmitRuntimeWarnings(int currentFrame, int idx, GameManager gm, TeleportSpec spec)
        {
            if (gm.gameState != GameState.PLAYING)
                EmitWarn("TELEPORT_WARN_GAMESTATE", string.Format(CultureInfo.InvariantCulture, "f={0} idx={1} state={2}", currentFrame, idx, gm.gameState));

            if (gm.IsInSceneTransition)
                EmitWarn("TELEPORT_WARN_IN_TRANSITION", string.Format(CultureInfo.InvariantCulture, "f={0} idx={1} curScene={2}", currentFrame, idx, Sanitize(gm.sceneName)));

            if (gm.isPaused)
                EmitWarn("TELEPORT_WARN_PAUSED", string.Format(CultureInfo.InvariantCulture, "f={0} idx={1}", currentFrame, idx));

            if (gm.playerData != null && gm.playerData.atBench)
                EmitWarn("TELEPORT_WARN_AT_BENCH", string.Format(CultureInfo.InvariantCulture, "f={0} idx={1}", currentFrame, idx));

            HeroController hc = HeroController.instance;
            if (hc == null)
            {
                EmitWarn("TELEPORT_WARN_NO_HERO", string.Format(CultureInfo.InvariantCulture, "f={0} idx={1}", currentFrame, idx));
                return;
            }

            if (hc.controlReqlinquished)
                EmitWarn("TELEPORT_WARN_CONTROL_RELINQUISHED", string.Format(CultureInfo.InvariantCulture, "f={0} idx={1}", currentFrame, idx));

            if (hc.cState != null)
            {
                if (hc.cState.dead)
                    EmitWarn("TELEPORT_WARN_HERO_DEAD", string.Format(CultureInfo.InvariantCulture, "f={0} idx={1}", currentFrame, idx));
                if (hc.cState.hazardDeath)
                    EmitWarn("TELEPORT_WARN_HAZARD_DEATH", string.Format(CultureInfo.InvariantCulture, "f={0} idx={1}", currentFrame, idx));
                if (hc.cState.superDashing)
                    EmitWarn("TELEPORT_WARN_SUPERDASH_CARRY", string.Format(CultureInfo.InvariantCulture, "f={0} idx={1}", currentFrame, idx));
                if (hc.cState.spellQuake)
                    EmitWarn("TELEPORT_WARN_QUAKE_CARRY", string.Format(CultureInfo.InvariantCulture, "f={0} idx={1}", currentFrame, idx));
            }
        }

        private static void ExecuteGateTeleport(GameManager gm, TeleportSpec spec, bool sameScene)
        {
            if (sameScene)
            {
                HeroController hc = HeroController.instance;
                if (hc == null)
                {
                    EmitWarn("TELEPORT_SAME_SCENE_NO_HERO", "key=" + Sanitize(spec.Key));
                    return;
                }

                TransitionPoint gate = FindTransitionPointInCurrentScene(spec.GateName);
                if (gate == null)
                {
                    EmitWarn(
                        "TELEPORT_SAME_SCENE_GATE_NOT_FOUND",
                        string.Format(CultureInfo.InvariantCulture, "scene={0} gate={1}", Sanitize(spec.SceneName), Sanitize(spec.GateName)));
                    return;
                }

                if (hc.cState != null)
                {
                    if (hc.cState.superDashing)
                        hc.exitedSuperDashing = true;
                    if (hc.cState.spellQuake)
                        hc.exitedQuake = true;
                }
                gm.SetState(GameState.ENTERING_LEVEL);
                hc.StartCoroutine(hc.EnterScene(gate, 0f));
                return;
            }

            GameManager.SceneLoadInfo info = new GameManager.SceneLoadInfo
            {
                SceneName = spec.SceneName,
                EntryGateName = spec.GateName,
                HeroLeaveDirection = spec.LeaveDirection.HasValue
                    ? spec.LeaveDirection
                    : (spec.CleanHero ? (GatePosition?)GatePosition.bottom : null),
                EntryDelay = 0f,
                PreventCameraFadeOut = !spec.Fade,
                WaitForSceneTransitionCameraFade = spec.Fade,
                Visualization = GameManager.SceneLoadVisualizations.Default,
                AlwaysUnloadUnusedAssets = false
            };
            gm.BeginSceneTransition(info);
        }

        private static void ExecuteRespawnTeleport(GameManager gm, TeleportSpec spec, bool sameScene)
        {
            if (sameScene)
            {
                HeroController hc = HeroController.instance;
                if (hc == null)
                {
                    EmitWarn("TELEPORT_SAME_SCENE_NO_HERO", "key=" + Sanitize(spec.Key));
                    return;
                }

                GameObject marker = FindRespawnPointInCurrentScene(spec.MarkerName);
                if (marker == null)
                {
                    EmitWarn(
                        "TELEPORT_SAME_SCENE_MARKER_NOT_FOUND",
                        string.Format(CultureInfo.InvariantCulture, "scene={0} marker={1}", Sanitize(spec.SceneName), Sanitize(spec.MarkerName)));
                    return;
                }

                Vector3 mpos = marker.transform.position;
                hc.transform.position = new Vector3(mpos.x, mpos.y, hc.transform.position.z);
                if (spec.HasFacing)
                {
                    if (spec.FacingRight)
                        hc.FaceRight();
                    else
                        hc.FaceLeft();
                }
                if (gm.cameraCtrl != null)
                    gm.cameraCtrl.PositionToHero(true);
                return;
            }

            PlayerData pd = gm.playerData;
            if (pd == null)
            {
                EmitWarn("TELEPORT_NO_PLAYERDATA", "key=" + Sanitize(spec.Key));
                return;
            }

            if (!spec.PersistRespawn)
            {
                _pendingRestoreRespawn = new SavedRespawnState
                {
                    Scene = pd.respawnScene,
                    Marker = pd.respawnMarkerName,
                    Type = pd.respawnType,
                    FacingRight = pd.respawnFacingRight,
                    AtBench = pd.atBench
                };
                gm.OnFinishedSceneTransition -= OnFinishedSceneTransitionRestoreRespawn;
                gm.OnFinishedSceneTransition += OnFinishedSceneTransitionRestoreRespawn;
            }

            pd.respawnScene = spec.SceneName;
            pd.respawnMarkerName = spec.MarkerName;
            pd.respawnType = spec.RespawnType;
            if (spec.HasFacing)
                pd.respawnFacingRight = spec.FacingRight;
            pd.atBench = spec.RespawnType == 1;

            gm.ReadyForRespawn(false);
        }

        private static void ExecutePosTeleport(GameManager gm, TeleportSpec spec, bool sameScene)
        {
            if (sameScene)
            {
                ApplyPos(gm, spec, false);
                return;
            }

            _pendingPosSpec = spec;
            _pendingPosUseDreamGate = string.IsNullOrEmpty(spec.RefGate);
            gm.OnFinishedSceneTransition -= OnFinishedSceneTransitionApplyPos;
            gm.OnFinishedSceneTransition += OnFinishedSceneTransitionApplyPos;

            GameManager.SceneLoadInfo info = new GameManager.SceneLoadInfo
            {
                SceneName = spec.SceneName,
                EntryGateName = spec.RefGate ?? string.Empty,
                HeroLeaveDirection = spec.CleanHero ? (GatePosition?)GatePosition.bottom : null,
                EntryDelay = 0f,
                PreventCameraFadeOut = !spec.Fade,
                WaitForSceneTransitionCameraFade = spec.Fade,
                Visualization = GameManager.SceneLoadVisualizations.Default,
                AlwaysUnloadUnusedAssets = false
            };
            gm.BeginSceneTransition(info);
        }

        private static void ApplyCleanHeroState(GameManager gm, TeleportSpec spec)
        {
            if (gm.playerData != null)
                gm.playerData.atBench = false;

            HeroController hc = HeroController.instance;
            if (hc == null)
                return;

            // Cancel any in-flight HeroController / GameManager transition/respawn coroutines
            // (GameManager.EnterHero owns HeroController.Respawn() / EnterScene() coroutines).
            if (!gm.IsInSceneTransition)
                gm.StopAllCoroutines();
            hc.StopAllCoroutines();
            hc.StartAnimationControl();
            hc.controlReqlinquished = false;
            hc.ResetState();
            hc.exitedSuperDashing = false;
            hc.exitedQuake = false;
            hc.current_velocity = Vector2.zero;
            Rigidbody2D rb = hc.GetComponent<Rigidbody2D>();
            if (rb != null)
                rb.velocity = Vector2.zero;

            if (spec.HasFacing)
            {
                if (spec.FacingRight)
                    hc.FaceRight();
                else
                    hc.FaceLeft();
            }
            else
            {
                hc.FaceRight();
            }
        }

        public static void ApplyPendingCleanTransitionCoords()
        {
            if (!_pendingCleanTransitionReset)
                return;
            _pendingCleanTransitionReset = false;

            // Verified across all 499 level* assets (586,086 Transforms):
            // global X in [-3603, +1009.29], global Y in [-25004.10, +756.83].
            // (+8192, +8192) = 2^13 is exact in float32 and >= 10,337 units away from every scene object.
            const float SafeFarCoord = 8192f;
            HeroController hc = HeroController.instance;
            if (hc != null && hc.transform != null)
            {
                Vector3 hp = hc.transform.position;
                hc.transform.position = new Vector3(SafeFarCoord, SafeFarCoord, hp.z);
            }

            GameCameras gc = GameCameras.instance;
            if (gc != null)
            {
                if (gc.cameraTarget != null && gc.cameraTarget.transform != null)
                {
                    CameraTarget ct = gc.cameraTarget;
                    Vector3 tp = ct.transform.position;
                    Vector3 farTarget = new Vector3(SafeFarCoord, SafeFarCoord, tp.z);
                    ct.transform.position = farTarget;
                    ct.destination = farTarget;
                    ct.xLockMin = 0f;
                    ct.xLockMax = SafeFarCoord;
                    ct.yLockMin = 0f;
                    ct.yLockMax = SafeFarCoord;
                    ct.xOffset = 0f;
                    ct.dashOffset = 0f;
                    ct.fallOffset = 0f;
                    ct.enteredLeft = false;
                    ct.enteredRight = false;
                    ct.enteredTop = false;
                    ct.enteredBot = false;
                    ct.exitedLeft = false;
                    ct.exitedRight = false;
                    ct.exitedTop = false;
                    ct.exitedBot = false;
                    ct.superDashing = false;
                    ct.quaking = false;
                }
                if (gc.cameraController != null && gc.cameraController.transform != null)
                {
                    CameraController cc = gc.cameraController;
                    Vector3 cp = cc.transform.position;
                    Vector3 farCam = new Vector3(SafeFarCoord, SafeFarCoord, cp.z);
                    cc.transform.position = farCam;
                    cc.destination = farCam;
                    cc.lastFramePosition = farCam;
                    cc.xLimit = SafeFarCoord;
                    cc.yLimit = SafeFarCoord;
                    cc.xLockMin = 0f;
                    cc.xLockMax = SafeFarCoord;
                    cc.yLockMin = 0f;
                    cc.yLockMax = SafeFarCoord;
                    if (cc.lockZoneList != null)
                        cc.lockZoneList.Clear();
                }
                if (gc.mainCamera != null && gc.mainCamera.transform != null)
                {
                    Vector3 mp = gc.mainCamera.transform.position;
                    gc.mainCamera.transform.position = new Vector3(SafeFarCoord, SafeFarCoord, mp.z);
                }
            }
        }

        private static TeleportSpec ResolveSpec(string key)
        {
            if (string.IsNullOrEmpty(key))
                return null;
            TeleportSpec spec;
            if (KvTable.TryGetValue(key, out spec))
                return spec;

            bool suffixClean = false;
            string baseKey = key;
            if (baseKey.EndsWith(":clean", StringComparison.OrdinalIgnoreCase))
            {
                suffixClean = true;
                baseKey = baseKey.Substring(0, baseKey.Length - ":clean".Length).Trim();
                if (KvTable.TryGetValue(baseKey, out spec))
                    return spec.CloneWithClean(key);
            }

            TeleportSpec inlineSpec = TryParseInlineCoordKey(baseKey);
            if (inlineSpec != null && suffixClean)
                return inlineSpec.CloneWithClean(key);
            return inlineSpec;
        }

        private static TeleportSpec TryParseInlineCoordKey(string key)
        {
            if (string.IsNullOrEmpty(key) || key[key.Length - 1] != '}')
                return null;

            int braceIdx = key.LastIndexOf("_{", StringComparison.Ordinal);
            if (braceIdx <= 0)
                return null;

            string sceneName = key.Substring(0, braceIdx).Trim();
            if (sceneName.Length == 0)
                return null;

            string inner = key.Substring(braceIdx + 2, key.Length - braceIdx - 3);
            string[] xy = inner.Split(',');
            if (xy.Length != 2)
                return null;

            float x;
            float y;
            if (!float.TryParse(xy[0].Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out x))
                return null;
            if (!float.TryParse(xy[1].Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out y))
                return null;

            return new TeleportSpec
            {
                Key = key,
                SceneName = sceneName,
                Mode = TeleportMode.Pos,
                PosX = x,
                PosY = y,
                SnapToGround = false,
                HasFacing = false,
                Fade = true,
                RawValue = string.Format(CultureInfo.InvariantCulture, "pos:{0},{1}", x, y)
            };
        }

        private static TransitionPoint FindTransitionPointInCurrentScene(string gateName)
        {
            if (string.IsNullOrEmpty(gateName))
                return null;
            TransitionPoint[] gates = UnityEngine.Object.FindObjectsOfType<TransitionPoint>();
            if (gates == null)
                return null;
            for (int i = 0; i < gates.Length; i++)
            {
                TransitionPoint g = gates[i];
                if (g != null && string.Equals(g.name, gateName, StringComparison.Ordinal))
                    return g;
            }
            return null;
        }

        private static GameObject FindRespawnPointInCurrentScene(string markerName)
        {
            if (string.IsNullOrEmpty(markerName))
                return null;
            GameObject[] points = GameObject.FindGameObjectsWithTag("RespawnPoint");
            if (points == null)
                return null;
            for (int i = 0; i < points.Length; i++)
            {
                GameObject p = points[i];
                if (p != null && string.Equals(p.name, markerName, StringComparison.Ordinal))
                    return p;
            }
            return null;
        }

        private static void OnFinishedSceneTransitionRestoreRespawn()
        {
            GameManager gm = GameManager.instance;
            if (gm != null)
                gm.OnFinishedSceneTransition -= OnFinishedSceneTransitionRestoreRespawn;

            SavedRespawnState saved = _pendingRestoreRespawn;
            _pendingRestoreRespawn = null;
            if (saved == null || gm == null || gm.playerData == null)
                return;

            gm.playerData.respawnScene = saved.Scene;
            gm.playerData.respawnMarkerName = saved.Marker;
            gm.playerData.respawnType = saved.Type;
            gm.playerData.respawnFacingRight = saved.FacingRight;
            gm.playerData.atBench = saved.AtBench;
        }

        private static void OnFinishedSceneTransitionApplyPos()
        {
            GameManager gm = GameManager.instance;
            if (gm != null)
                gm.OnFinishedSceneTransition -= OnFinishedSceneTransitionApplyPos;

            TeleportSpec spec = _pendingPosSpec;
            bool useDreamGate = _pendingPosUseDreamGate;
            _pendingPosSpec = null;
            _pendingPosUseDreamGate = false;

            if (spec != null && gm != null)
                ApplyPos(gm, spec, useDreamGate);
        }

        private static void ApplyPos(GameManager gm, TeleportSpec spec, bool useDreamGate)
        {
            HeroController hc = HeroController.instance;
            if (hc == null)
            {
                EmitWarn("TELEPORT_APPLY_POS_NO_HERO", "key=" + Sanitize(spec.Key));
                return;
            }

            Vector3 target = new Vector3(spec.PosX, spec.PosY, hc.transform.position.z);
            if (spec.SnapToGround)
            {
                Vector3 ground = hc.FindGroundPoint(new Vector2(spec.PosX, spec.PosY), false);
                target = new Vector3(ground.x, ground.y, hc.transform.position.z);
            }

            hc.transform.position = target;
            if (spec.HasFacing)
            {
                if (spec.FacingRight)
                    hc.FaceRight();
                else
                    hc.FaceLeft();
            }

            if (useDreamGate)
                hc.EnterSceneDreamGate();

            if (gm.cameraCtrl != null)
                gm.cameraCtrl.PositionToHero(true);
        }

        private static string ResolveKvPath(ModConfig cfg)
        {
            if (cfg != null && !string.IsNullOrEmpty(cfg.TeleportKvPath))
                return cfg.TeleportKvPath;

            try
            {
                string asmDir = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
                if (!string.IsNullOrEmpty(asmDir))
                {
                    string inManaged = Path.Combine(asmDir, "HKTASv1.teleports.ini");
                    if (File.Exists(inManaged))
                        return inManaged;

                    DirectoryInfo dataDir = Directory.GetParent(asmDir);
                    if (dataDir != null && dataDir.Parent != null)
                    {
                        string inRoot = Path.Combine(dataDir.Parent.FullName, "HKTASv1.teleports.ini");
                        if (File.Exists(inRoot))
                            return inRoot;
                    }
                }
            }
            catch
            {
                // Ignore path probing errors.
            }

            return string.Empty;
        }

        private static void LoadKvFile(string path)
        {
            try
            {
                string[] lines = File.ReadAllLines(path);
                for (int i = 0; i < lines.Length; i++)
                {
                    string line = lines[i].Trim();
                    if (line.Length == 0 || line[0] == '#' || line[0] == ';')
                        continue;

                    int eq = line.IndexOf('=');
                    if (eq <= 0)
                        continue;

                    string key = line.Substring(0, eq).Trim();
                    string val = line.Substring(eq + 1).Trim();
                    if (key.Length == 0 || val.Length == 0)
                        continue;

                    TeleportSpec spec = ParseSpec(key, val);
                    if (spec != null)
                    {
                        KvTable[key] = spec;
                    }
                    else
                    {
                        EmitWarn(
                            "TELEPORT_KV_PARSE_FAIL",
                            string.Format(CultureInfo.InvariantCulture, "line={0} key={1}", i + 1, Sanitize(key)));
                    }
                }
            }
            catch (Exception ex)
            {
                EmitWarn("TELEPORT_KV_READ_FAIL", "err=" + Sanitize(ex.Message));
            }
        }

        private static TeleportSpec ParseSpec(string key, string rawValue)
        {
            int lastUnderscore = key.LastIndexOf('_');
            if (lastUnderscore <= 0)
                return null;

            string sceneName = key.Substring(0, lastUnderscore);
            string[] parts = rawValue.Split(':');
            if (parts.Length < 2)
                return null;

            string kind = parts[0].Trim();
            TeleportSpec spec = new TeleportSpec
            {
                Key = key,
                SceneName = sceneName,
                RawValue = rawValue,
                Fade = true
            };

            if (kind.Equals("gate", StringComparison.OrdinalIgnoreCase))
            {
                spec.Mode = TeleportMode.Gate;
                spec.GateName = parts[1].Trim();
                if (spec.GateName.Length == 0)
                    return null;

                for (int i = 2; i < parts.Length; i++)
                    ApplyCommonOption(spec, parts[i].Trim(), true);
                return spec;
            }

            if (kind.Equals("respawn", StringComparison.OrdinalIgnoreCase))
            {
                spec.Mode = TeleportMode.Respawn;
                spec.MarkerName = parts[1].Trim();
                if (spec.MarkerName.Length == 0)
                    return null;

                int rtype = 0;
                int optStart = 2;
                if (parts.Length > 2 && int.TryParse(parts[2].Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out rtype))
                {
                    spec.RespawnType = rtype;
                    optStart = 3;
                }
                for (int i = optStart; i < parts.Length; i++)
                    ApplyCommonOption(spec, parts[i].Trim(), false);
                return spec;
            }

            if (kind.Equals("pos", StringComparison.OrdinalIgnoreCase))
            {
                spec.Mode = TeleportMode.Pos;
                string[] xy = parts[1].Split(',');
                if (xy.Length != 2)
                    return null;
                float x;
                float y;
                if (!float.TryParse(xy[0].Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out x))
                    return null;
                if (!float.TryParse(xy[1].Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out y))
                    return null;
                spec.PosX = x;
                spec.PosY = y;

                for (int i = 2; i < parts.Length; i++)
                    ApplyCommonOption(spec, parts[i].Trim(), false);
                return spec;
            }

            return null;
        }

        private static void ApplyCommonOption(TeleportSpec spec, string token, bool isGateMode)
        {
            if (token.Length == 0)
                return;

            int eq = token.IndexOf('=');
            if (eq > 0)
            {
                string k = token.Substring(0, eq).Trim();
                string v = token.Substring(eq + 1).Trim();
                if (k.Equals("scene", StringComparison.OrdinalIgnoreCase) && v.Length > 0)
                    spec.SceneName = v;
                else if (k.Equals("fade", StringComparison.OrdinalIgnoreCase))
                    spec.Fade = ParseBoolToken(v, spec.Fade);
                else if (k.Equals("persist", StringComparison.OrdinalIgnoreCase))
                    spec.PersistRespawn = ParseBoolToken(v, spec.PersistRespawn);
                else if (k.Equals("ground", StringComparison.OrdinalIgnoreCase))
                    spec.SnapToGround = ParseBoolToken(v, spec.SnapToGround);
                else if (k.Equals("refGate", StringComparison.OrdinalIgnoreCase))
                    spec.RefGate = v;
                else if (k.Equals("dir", StringComparison.OrdinalIgnoreCase))
                    spec.LeaveDirection = ParseGatePosition(v);
                else if (k.Equals("clean", StringComparison.OrdinalIgnoreCase))
                    spec.CleanHero = ParseBoolToken(v, spec.CleanHero);
                return;
            }

            if (token.Equals("clean", StringComparison.OrdinalIgnoreCase))
            {
                spec.CleanHero = true;
                return;
            }

            if (isGateMode)
            {
                GatePosition? gp = ParseGatePosition(token);
                if (gp.HasValue)
                    spec.LeaveDirection = gp;
                return;
            }

            if (token.Equals("right", StringComparison.OrdinalIgnoreCase))
            {
                spec.HasFacing = true;
                spec.FacingRight = true;
            }
            else if (token.Equals("left", StringComparison.OrdinalIgnoreCase))
            {
                spec.HasFacing = true;
                spec.FacingRight = false;
            }
            else if (token.Equals("ground", StringComparison.OrdinalIgnoreCase))
            {
                spec.SnapToGround = true;
            }
            else if (token.Equals("persist", StringComparison.OrdinalIgnoreCase))
            {
                spec.PersistRespawn = true;
            }
        }

        private static GatePosition? ParseGatePosition(string raw)
        {
            if (raw.Equals("left", StringComparison.OrdinalIgnoreCase)) return GatePosition.left;
            if (raw.Equals("right", StringComparison.OrdinalIgnoreCase)) return GatePosition.right;
            if (raw.Equals("top", StringComparison.OrdinalIgnoreCase)) return GatePosition.top;
            if (raw.Equals("bottom", StringComparison.OrdinalIgnoreCase) || raw.Equals("bot", StringComparison.OrdinalIgnoreCase)) return GatePosition.bottom;
            if (raw.Equals("door", StringComparison.OrdinalIgnoreCase)) return GatePosition.door;
            if (raw.Equals("unknown", StringComparison.OrdinalIgnoreCase)) return GatePosition.unknown;
            return null;
        }

        private static bool ParseBoolToken(string v, bool fallback)
        {
            if (v == "1" || v.Equals("true", StringComparison.OrdinalIgnoreCase)) return true;
            if (v == "0" || v.Equals("false", StringComparison.OrdinalIgnoreCase)) return false;
            return fallback;
        }

        private static string LoadQueueText(ModConfig cfg, out string source)
        {
            source = string.Empty;

            if (cfg != null && !string.IsNullOrEmpty(cfg.TeleportQueuePath))
            {
                source = cfg.TeleportQueuePath;
                return ReadTextOrLtmAnnotations(cfg.TeleportQueuePath);
            }

            string envMovie = Environment.GetEnvironmentVariable("HKTAS_MOVIE");
            if (!string.IsNullOrEmpty(envMovie) && File.Exists(envMovie))
            {
                source = envMovie;
                return ReadTextOrLtmAnnotations(envMovie);
            }

            string tempAnnotations = ResolveLibtasTempAnnotationsPath();
            if (!string.IsNullOrEmpty(tempAnnotations) && File.Exists(tempAnnotations))
            {
                source = tempAnnotations;
                try
                {
                    return File.ReadAllText(tempAnnotations, Encoding.UTF8);
                }
                catch (Exception ex)
                {
                    EmitWarn("TELEPORT_QUEUE_READ_FAIL", "err=" + Sanitize(ex.Message));
                }
            }

            return string.Empty;
        }

        private static string ResolveLibtasTempAnnotationsPath()
        {
            try
            {
                string home = Environment.GetEnvironmentVariable("HOME") ?? string.Empty;
                string xdgCfg = Environment.GetEnvironmentVariable("XDG_CONFIG_HOME");
                if (string.IsNullOrEmpty(xdgCfg) && home.Length > 0)
                    xdgCfg = Path.Combine(home, ".config");

                if (!string.IsNullOrEmpty(xdgCfg))
                {
                    string iniPath = Path.Combine(Path.Combine(xdgCfg, "libTAS"), "libTAS.ini");
                    if (File.Exists(iniPath))
                    {
                        string[] lines = File.ReadAllLines(iniPath);
                        for (int i = 0; i < lines.Length; i++)
                        {
                            string line = lines[i].Trim();
                            if (line.StartsWith("tempmoviedir=", StringComparison.OrdinalIgnoreCase))
                            {
                                string dir = line.Substring("tempmoviedir=".Length).Trim();
                                if (dir.Length > 0)
                                    return Path.Combine(dir, "annotations.txt");
                            }
                        }
                    }
                }

                string xdgData = Environment.GetEnvironmentVariable("XDG_DATA_HOME");
                if (string.IsNullOrEmpty(xdgData) && home.Length > 0)
                    xdgData = Path.Combine(Path.Combine(home, ".local"), "share");

                if (!string.IsNullOrEmpty(xdgData))
                    return Path.Combine(Path.Combine(Path.Combine(xdgData, "libTAS"), "movie"), "annotations.txt");
            }
            catch
            {
                // Ignore env/path probe errors.
            }

            return string.Empty;
        }

        private static string ReadTextOrLtmAnnotations(string path)
        {
            try
            {
                if (!File.Exists(path))
                    return string.Empty;

                byte[] header = new byte[2];
                using (FileStream probe = File.OpenRead(path))
                {
                    int read = probe.Read(header, 0, 2);
                    if (read == 2 && header[0] == 0x1F && header[1] == 0x8B)
                        return ExtractAnnotationsFromLtm(path);
                }

                return File.ReadAllText(path, Encoding.UTF8);
            }
            catch (Exception ex)
            {
                EmitWarn("TELEPORT_QUEUE_READ_FAIL", "err=" + Sanitize(ex.Message));
                return string.Empty;
            }
        }

        private static string ExtractAnnotationsFromLtm(string ltmPath)
        {
            byte[] header = new byte[512];
            byte[] skipBuf = new byte[4096];

            using (FileStream fs = File.OpenRead(ltmPath))
            using (GZipStream gz = new GZipStream(fs, CompressionMode.Decompress))
            {
                while (ReadExact(gz, header, 0, 512) == 512)
                {
                    bool allZero = true;
                    for (int i = 0; i < 512; i++)
                    {
                        if (header[i] != 0)
                        {
                            allZero = false;
                            break;
                        }
                    }
                    if (allZero)
                        break;

                    string name = ReadNullTerminatedAscii(header, 0, 100).Trim();
                    long size = ParseOctal(header, 124, 12);
                    if (size < 0)
                        break;

                    string normalized = name;
                    while (normalized.StartsWith("./", StringComparison.Ordinal))
                        normalized = normalized.Substring(2);

                    if (normalized.Equals("annotations.txt", StringComparison.OrdinalIgnoreCase))
                    {
                        if (size == 0)
                            return string.Empty;
                        byte[] payload = new byte[(int)size];
                        int got = ReadExact(gz, payload, 0, (int)size);
                        return Encoding.UTF8.GetString(payload, 0, got);
                    }

                    long padded = ((size + 511L) / 512L) * 512L;
                    if (!SkipExact(gz, padded, skipBuf))
                        break;
                }
            }

            return string.Empty;
        }

        private static int ReadExact(Stream s, byte[] buf, int offset, int count)
        {
            int total = 0;
            while (total < count)
            {
                int n = s.Read(buf, offset + total, count - total);
                if (n <= 0)
                    break;
                total += n;
            }
            return total;
        }

        private static bool SkipExact(Stream s, long count, byte[] scratch)
        {
            long remaining = count;
            while (remaining > 0L)
            {
                int toRead = remaining > scratch.Length ? scratch.Length : (int)remaining;
                int n = s.Read(scratch, 0, toRead);
                if (n <= 0)
                    return false;
                remaining -= n;
            }
            return true;
        }

        private static string ReadNullTerminatedAscii(byte[] buf, int offset, int maxLen)
        {
            int end = offset;
            int limit = offset + maxLen;
            while (end < limit && buf[end] != 0)
                end++;
            return Encoding.ASCII.GetString(buf, offset, end - offset);
        }

        private static long ParseOctal(byte[] buf, int offset, int len)
        {
            long val = 0;
            int limit = offset + len;
            for (int i = offset; i < limit; i++)
            {
                byte b = buf[i];
                if (b == 0 || b == (byte)' ')
                {
                    if (val > 0)
                        break;
                    continue;
                }
                if (b < (byte)'0' || b > (byte)'7')
                    return -1;
                val = (val << 3) + (b - (byte)'0');
            }
            return val;
        }

        private static void ParseTeleportBlock(string text)
        {
            bool inBlock = false;
            using (StringReader reader = new StringReader(text))
            {
                string rawLine;
                while ((rawLine = reader.ReadLine()) != null)
                {
                    string line = rawLine.Trim();
                    if (line.Length == 0)
                        continue;

                    if (!inBlock)
                    {
                        if (line.Equals("[HKTAS:TELEPORT]", StringComparison.OrdinalIgnoreCase))
                            inBlock = true;
                        continue;
                    }

                    if (line.Equals("[/HKTAS:TELEPORT]", StringComparison.OrdinalIgnoreCase))
                    {
                        inBlock = false;
                        continue;
                    }

                    int hash = line.IndexOf('#');
                    if (hash >= 0)
                        line = line.Substring(0, hash).Trim();
                    int semi = line.IndexOf(';');
                    if (semi >= 0)
                        line = line.Substring(0, semi).Trim();

                    if (line.Length > 0)
                        Queue.Add(line);
                }
            }
        }

        private static void EmitWarn(string code, string detail)
        {
            Bootstrap.WriteStdout(string.Format(
                CultureInfo.InvariantCulture,
                "[HKTAS:WARN] {0} {1}",
                code,
                detail), true);
        }

        private static string Sanitize(string value)
        {
            if (string.IsNullOrEmpty(value))
                return "-";
            return value.Replace(' ', '_').Replace('\t', '_').Replace('\r', '_').Replace('\n', '_');
        }
    }
}
