REPO_ROOT := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))
HK_ROOT ?= $(shell bash -c 'source "$(REPO_ROOT)/scripts/common-paths.sh" && hktas_resolve_hk_root')
HK_MANAGED_DIR ?= $(HK_ROOT)/hollow_knight_Data/Managed
MONO_CECIL_DIR ?=
BASE_MOVIE ?=
SAVE ?=
PATCHER_DLL := $(REPO_ROOT)/tools/HKTAS.Patcher/bin/Release/HKTAS.Patcher.dll
ROOM_AUDIT_ARGS := $(if $(BASE_MOVIE),--base-movie "$(BASE_MOVIE)",) $(if $(SAVE),--save "$(SAVE)",)

.PHONY: build deploy restore status audit teleports autotest room-audit room-audit-suite room-audit-cycle

build:
	dotnet build "$(REPO_ROOT)/src/HKTASv1/HKTASv1.csproj" -c Release -nologo -p:HKManagedDir="$(HK_MANAGED_DIR)"
	dotnet build "$(REPO_ROOT)/tools/HKTAS.Patcher/HKTAS.Patcher.csproj" -c Release -nologo $(if $(MONO_CECIL_DIR),-p:MonoCecilDir="$(MONO_CECIL_DIR)",)

deploy:
	bash "$(REPO_ROOT)/scripts/build-and-deploy.sh"

restore:
	bash "$(REPO_ROOT)/scripts/restore-vanilla.sh"

status:
	@test -f "$(PATCHER_DLL)" || dotnet build "$(REPO_ROOT)/tools/HKTAS.Patcher/HKTAS.Patcher.csproj" -c Release -nologo $(if $(MONO_CECIL_DIR),-p:MonoCecilDir="$(MONO_CECIL_DIR)",)
	dotnet "$(PATCHER_DLL)" status "$(HK_MANAGED_DIR)"

audit:
	@test -f "$(PATCHER_DLL)" || dotnet build "$(REPO_ROOT)/tools/HKTAS.Patcher/HKTAS.Patcher.csproj" -c Release -nologo $(if $(MONO_CECIL_DIR),-p:MonoCecilDir="$(MONO_CECIL_DIR)",)
	dotnet "$(PATCHER_DLL)" audit "$(HK_MANAGED_DIR)"

teleports:
	node "$(REPO_ROOT)/tools/sentinel/gen-teleport-kv.ts" --data-dir "$(HK_ROOT)/hollow_knight_Data" --out "$(REPO_ROOT)/HKTASv1.teleports.ini"

room-audit:
	node "$(REPO_ROOT)/tools/sentinel/room-audit.ts" --target "$(TARGET)" $(ROOM_AUDIT_ARGS)

room-audit-suite:
	node "$(REPO_ROOT)/tools/sentinel/room-audit.ts" --suite "$(or $(SUITE),default)" --trace-rng $(ROOM_AUDIT_ARGS)

room-audit-cycle:
	node "$(REPO_ROOT)/tools/sentinel/room-audit.ts" --cycle "$(or $(CYCLE),default)" --trace-rng $(ROOM_AUDIT_ARGS)

autotest:
	node "$(REPO_ROOT)/tools/sentinel/autotest.ts" --movie "$(BASE_MOVIE)" --runs "$(or $(RUNS),3)" --jobs "$(or $(JOBS),1)" --headless --isolate-tmp --manifest "$(REPO_ROOT)/docs/patch-manifest-1.4.3.2.json"
