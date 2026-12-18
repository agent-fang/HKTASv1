using System.Security.Cryptography;
using System.Text.Json;
using Mono.Cecil;
using Mono.Cecil.Cil;
using Mono.Cecil.Rocks;

namespace HKTAS.Patcher;

internal sealed record PatchSiteEntry(
    int SiteId,
    string Assembly,
    string TypeName,
    string MethodName,
    string IlOffset,
    string Category,
    string OriginalTarget,
    string HookTarget);

internal static class Program
{
    private static readonly string[] TargetAssemblies =
    {
        "Assembly-CSharp.dll",
        "Assembly-CSharp-firstpass.dll",
        "PlayMaker.dll",
    };

    private static int Main(string[] args)
    {
        if (args.Length < 2)
        {
            Console.Error.WriteLine("Usage:");
            Console.Error.WriteLine("  HKTAS.Patcher audit   <ManagedDir>");
            Console.Error.WriteLine("  HKTAS.Patcher status  <ManagedDir>");
            Console.Error.WriteLine("  HKTAS.Patcher patch   <ManagedDir> <HKTASv1.dll> [ManifestJsonOut]");
            Console.Error.WriteLine("  HKTAS.Patcher restore <ManagedDir>");
            return 2;
        }

        var cmd = args[0];
        var managedDir = Path.GetFullPath(args[1]);
        if (!Directory.Exists(managedDir))
            return Fail($"Managed directory not found: {managedDir}");

        return cmd switch
        {
            "audit" => RunAudit(managedDir),
            "status" => RunStatus(managedDir),
            "patch" => args.Length >= 3
                ? RunPatch(managedDir, Path.GetFullPath(args[2]), args.Length >= 4 ? Path.GetFullPath(args[3]) : null)
                : Fail("Missing <HKTASv1.dll> argument."),
            "restore" => RunRestore(managedDir),
            _ => Fail($"Unknown command: {cmd}"),
        };
    }

    private static int Fail(string msg)
    {
        Console.Error.WriteLine($"[ERROR] {msg}");
        return 1;
    }

    private static int RunStatus(string managedDir)
    {
        var modPath = Path.Combine(managedDir, "HKTASv1.dll");
        Console.WriteLine($"HKTASv1.dll: exists={File.Exists(modPath)} sha256={(File.Exists(modPath) ? ShortSha(modPath) : "-")}");
        var resolver = CreateResolver(managedDir);
        foreach (var name in TargetAssemblies)
        {
            var path = Path.Combine(managedDir, name);
            var orig = path + ".orig";
            bool patched = false;
            string runtime = "-";
            bool signed = false;
            if (File.Exists(path))
            {
                using var asm = AssemblyDefinition.ReadAssembly(path, new ReaderParameters { AssemblyResolver = resolver });
                patched = asm.MainModule.AssemblyReferences.Any(r => r.Name == "HKTASv1");
                runtime = asm.MainModule.RuntimeVersion;
                signed = asm.Name.HasPublicKey;
            }
            Console.WriteLine($"{name,-30} patched={patched,-5} orig={File.Exists(orig),-5} clr={runtime,-11} signed={signed,-5} sha256={(File.Exists(path) ? ShortSha(path) : "-")}");
        }
        return 0;
    }

    private static int RunRestore(string managedDir)
    {
        int restored = 0;
        foreach (var name in TargetAssemblies)
        {
            var path = Path.Combine(managedDir, name);
            var orig = path + ".orig";
            if (File.Exists(orig))
            {
                File.Copy(orig, path, overwrite: true);
                Console.WriteLine($"Restored {name} from .orig (SHA256={ShortSha(path)})");
                restored++;
            }
        }

        foreach (var extra in new[] { "HKTASv1.dll", "HKTASv1.pdb" })
        {
            var p = Path.Combine(managedDir, extra);
            if (File.Exists(p))
            {
                File.Delete(p);
                Console.WriteLine($"Removed {extra}");
            }
        }

        Console.WriteLine($"Restore complete ({restored} assemblies restored).");
        return 0;
    }

    private static int RunPatch(string managedDir, string modDllPath, string? manifestOutPath)
    {
        if (!File.Exists(modDllPath))
            return Fail($"Mod DLL not found: {modDllPath}");

        var resolver = CreateResolver(managedDir);
        resolver.AddSearchDirectory(Path.GetDirectoryName(modDllPath)!);

        // Verify HKTASv1.dll runtime compatibility before touching game files
        using var modAsm = AssemblyDefinition.ReadAssembly(modDllPath, new ReaderParameters { AssemblyResolver = resolver });
        if (modAsm.MainModule.RuntimeVersion != "v2.0.50727")
            return Fail($"HKTASv1.dll CLR mismatch: expected v2.0.50727, got {modAsm.MainModule.RuntimeVersion}");
        foreach (var aref in modAsm.MainModule.AssemblyReferences)
        {
            if (aref.Name == "System.Runtime" || (aref.Name == "mscorlib" && aref.Version.Major != 2))
                return Fail($"HKTASv1.dll has incompatible reference: {aref.FullName}");
        }

        var hooksType = modAsm.MainModule.GetType("HKTASv1.Hooks")
            ?? throw new InvalidOperationException("HKTASv1.Hooks type not found in mod DLL.");
        var hookMethods = hooksType.Methods.ToDictionary(m => m.Name, m => m, StringComparer.Ordinal);

        // Copy HKTASv1.dll into Managed/
        var deployedModPath = Path.Combine(managedDir, "HKTASv1.dll");
        File.Copy(modDllPath, deployedModPath, overwrite: true);
        var pdbSrc = Path.ChangeExtension(modDllPath, ".pdb");
        var pdbDst = Path.ChangeExtension(deployedModPath, ".pdb");
        if (File.Exists(pdbSrc))
            File.Copy(pdbSrc, pdbDst, overwrite: true);

        Console.WriteLine($"Deployed HKTASv1.dll -> {deployedModPath} (CLR={modAsm.MainModule.RuntimeVersion}, SHA256={ShortSha(deployedModPath)})");

        var sites = new List<PatchSiteEntry>();
        int nextSiteId = 1;
        var summaryCounts = new Dictionary<string, int>(StringComparer.Ordinal);

        foreach (var asmName in TargetAssemblies)
        {
            var dstPath = Path.Combine(managedDir, asmName);
            if (!File.Exists(dstPath))
                return Fail($"Target assembly missing: {dstPath}");

            var origPath = dstPath + ".orig";
            if (!File.Exists(origPath))
            {
                using (var checkAsm = AssemblyDefinition.ReadAssembly(dstPath, new ReaderParameters { AssemblyResolver = resolver }))
                {
                    if (checkAsm.MainModule.AssemblyReferences.Any(r => r.Name == "HKTASv1"))
                        return Fail($"{asmName} is already patched and no .orig backup exists. Restore via Steam first.");
                }
                File.Copy(dstPath, origPath, overwrite: false);
                Console.WriteLine($"Created vanilla backup: {asmName}.orig (SHA256={ShortSha(origPath)})");
            }

            using var asm = AssemblyDefinition.ReadAssembly(origPath, new ReaderParameters { AssemblyResolver = resolver });
            var module = asm.MainModule;
            var importedHooks = new Dictionary<string, MethodReference>(StringComparer.Ordinal);
            MethodReference ImportHook(string name)
            {
                if (!importedHooks.TryGetValue(name, out var mr))
                {
                    mr = module.ImportReference(hookMethods[name]);
                    importedHooks[name] = mr;
                }
                return mr;
            }

            int asmPatches = 0;

            // Assembly-CSharp specific lifecycle & determinism hooks
            if (asmName == "Assembly-CSharp.dll")
            {
                asmPatches += InjectPrefixVoid(module, "StartManager", "Awake", ImportHook("OnGameBootstrap"), sites, ref nextSiteId, summaryCounts);
                asmPatches += InjectPrefixVoid(module, "GameManager", "Awake", ImportHook("OnGameBootstrap"), sites, ref nextSiteId, summaryCounts);
                asmPatches += InjectPrefixThis(module, "HealthManager", "OnEnable", ImportHook("OnHealthManagerEnable"), sites, ref nextSiteId, summaryCounts);
                asmPatches += InjectReturnFilter(module, "GameManager", "IsUnloadAssetsRequired", ImportHook("FilterIsUnloadAssetsRequired"), sites, ref nextSiteId, summaryCounts);
                asmPatches += InjectArg1Filter(module, "SceneLoad", "set_IsUnloadAssetsRequired", ImportHook("FilterSceneLoadUnloadFlag"), sites, ref nextSiteId, summaryCounts);
                asmPatches += InjectArg1Filter(module, "SceneLoad", "set_IsGarbageCollectRequired", ImportHook("FilterSceneLoadGcFlag"), sites, ref nextSiteId, summaryCounts);
            }

            // Call-site rewriting across all methods
            foreach (var type in EnumerateAllTypes(module.Types))
            {
                foreach (var method in type.Methods)
                {
                    if (!method.HasBody) continue;
                    asmPatches += RewriteCallSites(asmName, type, method, ImportHook, sites, ref nextSiteId, summaryCounts);
                }
            }

            // Write atomically and verify metadata purity
            var tmpPath = dstPath + ".tmp";
            asm.Write(tmpPath);
            VerifyPatchedAssembly(tmpPath, asmName);
            File.Move(tmpPath, dstPath, overwrite: true);
            Console.WriteLine($"Patched {asmName,-30}: {asmPatches,4} hooks woven (SHA256={ShortSha(dstPath)})");
        }

        Console.WriteLine("\n=== Patch Summary ===");
        foreach (var kv in summaryCounts.OrderBy(k => k.Key))
            Console.WriteLine($"  {kv.Key,-28}: {kv.Value}");
        Console.WriteLine($"  {"TOTAL",-28}: {sites.Count}");

        if (!string.IsNullOrEmpty(manifestOutPath))
        {
            Directory.CreateDirectory(Path.GetDirectoryName(manifestOutPath)!);
            var json = JsonSerializer.Serialize(new
            {
                generatedAtUtc = DateTime.UtcNow.ToString("O"),
                gameVersion = "1.4.3.2",
                totalSites = sites.Count,
                counts = summaryCounts,
                sites,
            }, new JsonSerializerOptions { WriteIndented = true });
            File.WriteAllText(manifestOutPath, json);
            Console.WriteLine($"Wrote site manifest -> {manifestOutPath}");
        }

        return 0;
    }

    private static int InjectPrefixVoid(
        ModuleDefinition module,
        string typeName,
        string methodName,
        MethodReference hook,
        List<PatchSiteEntry> sites,
        ref int nextSiteId,
        Dictionary<string, int> counts)
    {
        var method = FindRequiredMethod(module, typeName, methodName);
        method.Body.SimplifyMacros();
        var il = method.Body.GetILProcessor();
        var first = method.Body.Instructions[0];
        il.InsertBefore(first, il.Create(OpCodes.Call, hook));
        method.Body.OptimizeMacros();
        RecordSite(sites, ref nextSiteId, counts, "Assembly-CSharp.dll", typeName, methodName, "IL_0000", "Lifecycle", $"{typeName}::{methodName}", hook.Name);
        return 1;
    }

    private static int InjectPrefixThis(
        ModuleDefinition module,
        string typeName,
        string methodName,
        MethodReference hook,
        List<PatchSiteEntry> sites,
        ref int nextSiteId,
        Dictionary<string, int> counts)
    {
        var method = FindRequiredMethod(module, typeName, methodName);
        method.Body.SimplifyMacros();
        var il = method.Body.GetILProcessor();
        var first = method.Body.Instructions[0];
        il.InsertBefore(first, il.Create(OpCodes.Ldarg_0));
        il.InsertBefore(first, il.Create(OpCodes.Call, hook));
        method.Body.OptimizeMacros();
        RecordSite(sites, ref nextSiteId, counts, "Assembly-CSharp.dll", typeName, methodName, "IL_0000", "Lifecycle", $"{typeName}::{methodName}", hook.Name);
        return 1;
    }

    private static int InjectArg1Filter(
        ModuleDefinition module,
        string typeName,
        string methodName,
        MethodReference hook,
        List<PatchSiteEntry> sites,
        ref int nextSiteId,
        Dictionary<string, int> counts)
    {
        var method = FindRequiredMethod(module, typeName, methodName);
        method.Body.SimplifyMacros();
        var il = method.Body.GetILProcessor();
        var first = method.Body.Instructions[0];
        il.InsertBefore(first, il.Create(OpCodes.Ldarg_1));
        il.InsertBefore(first, il.Create(OpCodes.Call, hook));
        il.InsertBefore(first, il.Create(OpCodes.Starg, method.Parameters[0]));
        method.Body.OptimizeMacros();
        RecordSite(sites, ref nextSiteId, counts, "Assembly-CSharp.dll", typeName, methodName, "IL_0000", "SceneControl", $"{typeName}::{methodName}", hook.Name);
        return 1;
    }

    private static int InjectReturnFilter(
        ModuleDefinition module,
        string typeName,
        string methodName,
        MethodReference hook,
        List<PatchSiteEntry> sites,
        ref int nextSiteId,
        Dictionary<string, int> counts)
    {
        var method = FindRequiredMethod(module, typeName, methodName);
        method.Body.SimplifyMacros();
        var il = method.Body.GetILProcessor();
        var rets = method.Body.Instructions.Where(i => i.OpCode == OpCodes.Ret).ToList();
        foreach (var ret in rets)
        {
            // Mutate ret in-place so every branch targeting ret flows through the filter.
            ret.OpCode = OpCodes.Call;
            ret.Operand = hook;
            il.InsertAfter(ret, il.Create(OpCodes.Ret));
        }
        method.Body.OptimizeMacros();
        RecordSite(sites, ref nextSiteId, counts, "Assembly-CSharp.dll", typeName, methodName, "IL_RET", "SceneControl", $"{typeName}::{methodName}", hook.Name);
        return rets.Count;
    }

    private static int RewriteCallSites(
        string asmName,
        TypeDefinition type,
        MethodDefinition method,
        Func<string, MethodReference> importHook,
        List<PatchSiteEntry> sites,
        ref int nextSiteId,
        Dictionary<string, int> counts)
    {
        var body = method.Body;
        var matches = new List<(Instruction Ins, string Category, string OrigSig, string HookName, bool PassThis)>();

        foreach (var ins in body.Instructions)
        {
            if (ins.OpCode != OpCodes.Call && ins.OpCode != OpCodes.Callvirt && ins.OpCode != OpCodes.Newobj)
                continue;
            if (ins.Operand is not MethodReference mr)
                continue;

            var mapped = MapCallSite(ins, mr, type.FullName, method.Name);
            if (mapped.HasValue)
            {
                var origSig = $"{mr.DeclaringType.FullName}::{mr.Name}({string.Join(",", mr.Parameters.Select(p => p.ParameterType.Name))})";
                matches.Add((ins, mapped.Value.Category, origSig, mapped.Value.HookName, mapped.Value.PassThis));
            }
        }

        if (matches.Count == 0)
            return 0;

        body.SimplifyMacros();
        var il = body.GetILProcessor();
        foreach (var (ins, cat, origSig, hookName, passThis) in matches)
        {
            string ilOffset = $"IL_{ins.Offset:X4}";
            int siteId = nextSiteId;
            RecordSite(sites, ref nextSiteId, counts, asmName, type.FullName, method.Name, ilOffset, cat, origSig, hookName);

            var hookRef = importHook(hookName);
            // Mutate call instruction in-place into ldc.i4 <siteId> so all branches/EH handlers stay valid.
            ins.OpCode = OpCodes.Ldc_I4;
            ins.Operand = siteId;
            if (passThis)
            {
                var ldThis = il.Create(OpCodes.Ldarg_0);
                il.InsertAfter(ins, ldThis);
                il.InsertAfter(ldThis, il.Create(OpCodes.Call, hookRef));
            }
            else
            {
                il.InsertAfter(ins, il.Create(OpCodes.Call, hookRef));
            }
        }
        body.OptimizeMacros();
        return matches.Count;
    }

    private static bool IsVisualOrAudioRngSite(string callerTypeName, string callerMethodName)
    {
        // 1. Screen-space post-processing (OnRenderImage film grain)
        if (callerTypeName.StartsWith("UnityStandardAssets.ImageEffects.", StringComparison.Ordinal))
            return true;

        // 2. Pure audio pitch / clip selection
        if (callerTypeName == "AudioEvent" ||
            callerTypeName == "AudioEventRandom" ||
            callerTypeName == "AudioSourcePitchRandomizer" ||
            callerTypeName == "HeroAudioController" ||
            callerTypeName == "RandomAudioClipTable" ||
            callerTypeName == "RandomAudioStart" ||
            callerTypeName == "SceneryTriggerCircle" ||
            callerTypeName == "HutongGames.PlayMaker.Actions.AudioPlayerOneShot" ||
            callerTypeName == "HutongGames.PlayMaker.Actions.AudioPlayerOneShotSingle" ||
            callerTypeName == "HutongGames.PlayMaker.Actions.AudioPlayRandom" ||
            callerTypeName == "HutongGames.PlayMaker.Actions.AudioPlayRandomSingle" ||
            (callerTypeName == "Extensions" && callerMethodName == "PlayOnSource") ||
            (callerTypeName == "GeoControl" && callerMethodName == "PlayCollectSound") ||
            (callerTypeName == "GeoControl" && callerMethodName == "OnCollisionEnter2D") ||
            (callerTypeName == "GrassBehaviour" && callerMethodName == "PlayRandomSound") ||
            (callerTypeName == "TinkEffect" && callerMethodName == "OnTriggerEnter2D") ||
            (callerTypeName == "LiftPlatform" && callerMethodName == "OnCollisionEnter2D") ||
            (callerTypeName == "DustyPlatform" && callerMethodName == "OnCollisionEnter2D"))
            return true;

        // 3. Pure cosmetic debris, props, grass, ambient scenery, sprite/UI anims, and visual jitters
        if (callerTypeName == "SimpleRock" ||
            callerTypeName == "DebrisParticle" ||
            callerTypeName == "DebrisPiece" ||
            callerTypeName == "Grass" ||
            callerTypeName == "GrassBehaviour" ||
            callerTypeName == "GrassSpriteBehaviour" ||
            callerTypeName == "TownGrass" ||
            callerTypeName == "GlobControl" ||
            callerTypeName == "CrystalPieceSize" ||
            callerTypeName == "DropCrystal" ||
            callerTypeName == "Breakable" ||
            callerTypeName == "Breakable/FlingObject" ||
            callerTypeName == "BreakableInfectedVine" ||
            callerTypeName == "BreakableObject" ||
            callerTypeName == "BreakableObject/FlingObject" ||
            callerTypeName == "BreakablePole" ||
            callerTypeName == "BreakablePoleSimple" ||
            callerTypeName == "BreakableWithExternalDebris" ||
            callerTypeName == "PushableRubble" ||
            callerTypeName == "CorpseHatcher" ||
            callerTypeName == "CorpseZomHive" ||
            callerTypeName == "EnemyHitEffectsShade" ||
            (callerTypeName == "EnemyDeathEffects" && callerMethodName == "EmitCorpse") ||
            callerTypeName == "PlayFromRandomFrame" ||
            callerTypeName == "RecycleAfter2dtkAnimation" ||
            callerTypeName == "SetRandomSpriteId" ||
            callerTypeName == "tk2dSpriteAnimator" ||
            callerTypeName == "tk2dRuntime.SpriteCollectionGenerator" ||
            callerTypeName == "InvAnimateUpAndDown" ||
            callerTypeName == "CharmDisplay" ||
            callerTypeName == "SetZ" ||
            callerTypeName == "SetZRandom" ||
            callerTypeName == "RandomRotation" ||
            callerTypeName == "RandomRotationRange" ||
            callerTypeName == "RandomScale" ||
            callerTypeName == "SpinSelf" ||
            callerTypeName == "SpinSelfSimple" ||
            callerTypeName == "JumpEffects" ||
            callerTypeName == "SoftLandEffect" ||
            callerTypeName == "SplashAnimator" ||
            callerTypeName == "SpatterHoney" ||
            callerTypeName == "SpatterOrange" ||
            callerTypeName == "InfectedBurstLarge" ||
            callerTypeName == "InfectedBurstSmall" ||
            callerTypeName == "FakeBat" ||
            callerTypeName == "iTween" ||
            callerTypeName == "HutongGames.PlayMaker.Actions.Flicker" ||
            callerTypeName == "HutongGames.PlayMaker.Actions.ObjectJitter" ||
            callerTypeName == "HutongGames.PlayMaker.Actions.ObjectJitterLocal" ||
            callerTypeName == "HutongGames.PlayMaker.Actions.ShakePosition" ||
            callerTypeName == "HutongGames.PlayMaker.Actions.SetRandomMaterial" ||
            callerTypeName == "HutongGames.PlayMaker.Actions.SetRandomRotation" ||
            callerTypeName == "HutongGames.PlayMaker.Actions.Tk2dSpriteSetIdRandom" ||
            callerTypeName == "HutongGames.PlayMaker.Actions.AnimatorFollow")
            return true;

        // Compiler-generated coroutine iterators for pure cosmetic/ambient effects
        if (callerTypeName.StartsWith("WaterDrip/", StringComparison.Ordinal) ||
            callerTypeName.StartsWith("Drip/", StringComparison.Ordinal) ||
            callerTypeName.StartsWith("GrubBGControl/", StringComparison.Ordinal) ||
            callerTypeName.StartsWith("BasicSpriteAnimator/", StringComparison.Ordinal) ||
            callerTypeName.StartsWith("PlayFromRandomFrameMecanim/", StringComparison.Ordinal) ||
            callerTypeName.StartsWith("BossStatue/<Jitter>", StringComparison.Ordinal) ||
            callerTypeName.StartsWith("Corpse/<DropThroughFloor>", StringComparison.Ordinal) ||
            callerTypeName.StartsWith("CorpseDeathStun/<Jitter>", StringComparison.Ordinal) ||
            callerTypeName.StartsWith("CorpseDeathStunChunker/<Jitter>", StringComparison.Ordinal) ||
            callerTypeName.StartsWith("CorpseFungusExplode/<Jitter>", StringComparison.Ordinal) ||
            callerTypeName.StartsWith("CorpseGoopExplode/<Jitter>", StringComparison.Ordinal) ||
            callerTypeName.StartsWith("DropPlatform/<Jitter>", StringComparison.Ordinal) ||
            callerTypeName.StartsWith("FlipPlatform/<Jitter>", StringComparison.Ordinal) ||
            callerTypeName.StartsWith("FakeBat/", StringComparison.Ordinal))
            return true;

        return false;
    }

    private static (string Category, string HookName, bool PassThis)? MapCallSite(Instruction ins, MethodReference mr, string callerTypeName, string callerMethodName)
    {
        var opCode = ins.OpCode;
        var decl = mr.DeclaringType.FullName;
        var name = mr.Name;
        int argc = mr.Parameters.Count;
        bool isVisualRng = IsVisualOrAudioRngSite(callerTypeName, callerMethodName);

        if (decl == "UnityEngine.SceneManagement.SceneManager")
        {
            if (name == "LoadSceneAsync")
            {
                if (argc == 1 && mr.Parameters[0].ParameterType.FullName == "System.String") return ("SceneBarrier", "LoadSceneAsyncName", false);
                if (argc == 2 && mr.Parameters[0].ParameterType.FullName == "System.String") return ("SceneBarrier", "LoadSceneAsyncNameMode", false);
                if (argc == 1 && mr.Parameters[0].ParameterType.FullName == "System.Int32") return ("SceneBarrier", "LoadSceneAsyncIndex", false);
                if (argc == 2 && mr.Parameters[0].ParameterType.FullName == "System.Int32") return ("SceneBarrier", "LoadSceneAsyncIndexMode", false);
            }
            else if (name == "LoadScene")
            {
                if (argc == 1 && mr.Parameters[0].ParameterType.FullName == "System.String") return ("SceneBarrier", "LoadSceneName", false);
                if (argc == 2 && mr.Parameters[0].ParameterType.FullName == "System.String") return ("SceneBarrier", "LoadSceneNameMode", false);
                if (argc == 1 && mr.Parameters[0].ParameterType.FullName == "System.Int32") return ("SceneBarrier", "LoadSceneIndex", false);
                if (argc == 2 && mr.Parameters[0].ParameterType.FullName == "System.Int32") return ("SceneBarrier", "LoadSceneIndexMode", false);
            }
        }
        else if (decl == "UnityEngine.AsyncOperation")
        {
            if (name == "set_allowSceneActivation" && argc == 1) return ("SceneBarrier", "SetAllowSceneActivation", false);
            if (name == "get_allowSceneActivation" && argc == 0) return ("SceneBarrier", "GetAllowSceneActivation", false);
            if (name == "get_progress" && argc == 0) return ("SceneBarrier", "GetProgress", false);
            if (name == "get_isDone" && argc == 0) return ("SceneBarrier", "GetIsDone", false);
        }
        else if (decl == "UnityEngine.Resources" && name == "UnloadUnusedAssets" && argc == 0)
        {
            return ("SceneBarrier", "UnloadUnusedAssets", false);
        }
        else if (decl == "UnityEngine.Random")
        {
            if (callerTypeName == "ObjectBounce" && callerMethodName == "OnCollisionEnter2D" && (name == "Range" || name == "RandomRange") && argc == 2)
            {
                var p0b = mr.Parameters[0].ParameterType.FullName;
                if (p0b == "System.Int32") return ("RngVisual", "RngVisualRangeInt", false);
                if (p0b == "System.Single")
                {
                    // Pitch randomization (loaded from pitchMax) is pure audio; bounce velocity jitter (0.8..1.2) is isolated by physics layer so PARTICLE/GRASS/CORPSE rocks never pollute gameplay RNG while SpellFluke stays on RngUnity.
                    if (ins.Previous?.Operand is FieldReference fr && fr.Name == "pitchMax")
                        return ("RngVisual", "RngVisualRangeFloat", false);
                    return ("RngLayerIsolated", "RngLayerIsolatedRangeFloat", true);
                }
            }
            if ((name == "InitState" || name == "set_seed") && argc == 1) return ("RngUnity", "RngInitState", false);
            if ((name == "Range" || name == "RandomRange") && argc == 2)
            {
                var p0 = mr.Parameters[0].ParameterType.FullName;
                if (p0 == "System.Int32") return isVisualRng ? ("RngVisual", "RngVisualRangeInt", false) : ("RngUnity", "RngRangeInt", false);
                if (p0 == "System.Single") return isVisualRng ? ("RngVisual", "RngVisualRangeFloat", false) : ("RngUnity", "RngRangeFloat", false);
            }
            if (name == "get_value" && argc == 0) return isVisualRng ? ("RngVisual", "RngVisualValue", false) : ("RngUnity", "RngValue", false);
            if (name == "get_insideUnitCircle" && argc == 0) return ("RngUnity", "RngInsideUnitCircle", false);
            if (name == "get_insideUnitSphere" && argc == 0) return ("RngUnity", "RngInsideUnitSphere", false);
            if (name == "get_onUnitSphere" && argc == 0) return ("RngUnity", "RngOnUnitSphere", false);
            if ((name == "get_rotation" || name == "get_rotationUniform") && argc == 0) return ("RngUnity", "RngRotation", false);
            if (name == "ColorHSV")
            {
                return argc switch
                {
                    0 => ("RngUnity", "RngColorHSV0", false),
                    2 => ("RngUnity", "RngColorHSV2", false),
                    4 => ("RngUnity", "RngColorHSV4", false),
                    6 => ("RngUnity", "RngColorHSV6", false),
                    8 => ("RngUnity", "RngColorHSV8", false),
                    _ => null,
                };
            }
        }
        else if (decl == "System.Random" && opCode == OpCodes.Newobj && name == ".ctor" && argc == 0)
        {
            return ("RngSystem", "CreateSystemRandom", false);
        }
        else if (decl == "System.Guid" && name == "NewGuid" && argc == 0)
        {
            return ("RngGuid", "NextGuid", false);
        }

        return null;
    }

    private static void VerifyPatchedAssembly(string path, string asmName)
    {
        var resolver = CreateResolver(Path.GetDirectoryName(path)!);
        using var asm = AssemblyDefinition.ReadAssembly(path, new ReaderParameters { AssemblyResolver = resolver });
        if (asm.MainModule.RuntimeVersion != "v2.0.50727")
            throw new InvalidOperationException($"{asmName}: runtime version drifted to {asm.MainModule.RuntimeVersion}");
        foreach (var aref in asm.MainModule.AssemblyReferences)
        {
            if (aref.Name == "System.Runtime" || (aref.Name == "mscorlib" && aref.Version.Major != 2))
                throw new InvalidOperationException($"{asmName}: invalid assembly reference {aref.FullName}");
        }
    }

    private static MethodDefinition FindRequiredMethod(ModuleDefinition module, string typeName, string methodName)
    {
        var type = module.GetType(typeName)
            ?? throw new InvalidOperationException($"Type not found: {typeName}");
        return type.Methods.FirstOrDefault(m => m.Name == methodName && m.HasBody)
            ?? throw new InvalidOperationException($"Method with body not found: {typeName}::{methodName}");
    }

    private static void RecordSite(
        List<PatchSiteEntry> sites,
        ref int nextSiteId,
        Dictionary<string, int> counts,
        string asmName,
        string typeName,
        string methodName,
        string ilOffset,
        string category,
        string origSig,
        string hookName)
    {
        sites.Add(new PatchSiteEntry(nextSiteId++, asmName, typeName, methodName, ilOffset, category, origSig, $"HKTASv1.Hooks::{hookName}"));
        counts[category] = counts.GetValueOrDefault(category) + 1;
    }

    private static int RunAudit(string managedDir)
    {
        var resolver = CreateResolver(managedDir);
        var readerParams = new ReaderParameters { AssemblyResolver = resolver };

        foreach (var asmName in TargetAssemblies)
        {
            var path = Path.Combine(managedDir, asmName);
            var origPath = path + ".orig";
            var readPath = File.Exists(origPath) ? origPath : path;
            if (!File.Exists(readPath)) continue;

            using var asm = AssemblyDefinition.ReadAssembly(readPath, readerParams);
            var counts = new Dictionary<string, int>(StringComparer.Ordinal);
            foreach (var type in EnumerateAllTypes(asm.MainModule.Types))
            {
                foreach (var method in type.Methods)
                {
                    if (!method.HasBody) continue;
                    foreach (var ins in method.Body.Instructions)
                    {
                        if (ins.Operand is not MethodReference mr) continue;
                        var mapped = MapCallSite(ins, mr, type.FullName, method.Name);
                        if (mapped.HasValue)
                            counts[mapped.Value.Category] = counts.GetValueOrDefault(mapped.Value.Category) + 1;
                    }
                }
            }
            Console.WriteLine($"=== Patchable Sites in {asmName} (SHA256={ShortSha(readPath)}, Signed={asm.Name.HasPublicKey}) ===");
            foreach (var kv in counts.OrderBy(k => k.Key))
                Console.WriteLine($"  {kv.Key,-20}: {kv.Value}");
        }
        return 0;
    }

    private static DefaultAssemblyResolver CreateResolver(string managedDir)
    {
        var resolver = new DefaultAssemblyResolver();
        resolver.AddSearchDirectory(managedDir);
        return resolver;
    }

    private static IEnumerable<TypeDefinition> EnumerateAllTypes(IEnumerable<TypeDefinition> types)
    {
        foreach (var t in types)
        {
            yield return t;
            if (t.HasNestedTypes)
            {
                foreach (var nt in EnumerateAllTypes(t.NestedTypes))
                    yield return nt;
            }
        }
    }

    private static string ShortSha(string path)
    {
        return Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(path)))[..16];
    }
}
