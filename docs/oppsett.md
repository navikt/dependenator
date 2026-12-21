[Dependenator](../README.md) / Oppsett

# Velg hva Dependenator skal teste

Kjør `node ../dependenator/bin/dependenator.mjs plan` fra apprepoet. Planen leser filene og foreslår en profil uten å kjøre prosjektets skript. Den kan skrive ut konflikter selv om kommandoen avslutter med kode 0.

## Velg profil

| Profil | Hva tester den? |
| --- | --- |
| `gradle` | Kjører `./gradlew build` med Java 25 som standard. |
| `gradle-unittest` | Kjører det samme bygget med Spring-profilen `unittest`. |
| `pnpm` | Installerer fra PR-ens låsfil og kjører teamets egen kommando. |
| `next` | Kopierer `nais/envs/.env.dev` til `.env.production` før typegenerering, typesjekk, lint, Vitest og bygg med pnpm. |
| `next-demo` | Tester oppstart og skjema i LPS-demoen på `/oppfolgingsplan-lps`. |
| `manual` | Teamets egen CI står for valideringen. Etter en rettelse må dere selv sette PR-en klar til review og kontrollere CI. |
| `off` | Ingen vurdering eller validering. Velg også en modus for [automerge](automerge.md). |

> [!NOTE]
> `manual` kan fortsatt vurdere og pushe rettelser om natten. Bruk `--no-nightly` for å velge **når** vurderinger starter. Bruk `--profile off --automerge preview` for å se kandidater uten å endre PR-er.

### Når velges profilen automatisk?

- **pnpm** krever `pnpm-lock.yaml` og `package.json` i roten, en eksakt `packageManager` som `pnpm@12.29.0` og skriptene `test` og `build`. Forslaget tar også med `lint` og `typecheck` når de finnes.
- **Gradle** velges når `gradlew` ligger i roten og det ikke finnes en `pnpm-lock.yaml` der.
- **Ellers** foreslås `manual`. Kontroller at ordinær CI reagerer på `pull_request` med typen `ready_for_review`. Velg `next` eller `gradle-unittest` eksplisitt når dere trenger disse.

For en Next.js-app som oppfyller kravene over, bruk samme valg under hele [installasjonen](../README.md#kom-i-gang).

```sh
node ../dependenator/bin/dependenator.mjs plan --profile next
node ../dependenator/bin/dependenator.mjs init --profile next
```

Etter kontroll av manifestet kjører du `init --profile next --approve` og deretter `check`. Bruk `pnpm` med egen kommando hvis dere trenger andre testverktøy eller et annet miljøoppsett.

## Tilpass et eksisterende oppsett

Rediger `.github/dependenator.json`. Kjør `plan` og `sync` i apprepoet. Ved endret manifest må du [godkjenne endringene](migrering.md#oppgrader-dependenator) før filene skrives. Avslutt med `check` og en PR.

### Test den kjørende appen

Legg en oppstartstest i `.github/dependenator/smoke.sh` på standardgrenen. Den separate valideringen henter skriptet fra commiten som startet kjøringen og sjekker filens kontrollsum før start. `next-demo` har sin egen test. `manual` og `off` bruker ingen slik test.

Skriptet kjører fra roten av den bygde PR-en med Bash og `-euo pipefail`. Det får fem minutter og bare `HOME`, `PATH`, `LANG` og `JAVA_HOME` i miljøet. Kjør appen med lokale testdata, sjekk et forventet svar og stopp prosesser med `trap`. Unngå hemmeligheter og delte miljøer. En feil stopper valideringen. Uten skript viser rapporten at testen ikke ble kjørt.

### Flere apper i samme repo

Eksempelet viser feltene du endrer i en eksisterende konfigurasjon. Behold blant annet `ref` og øvrige valg.

```json
{
  "profile": "pnpm",
  "command": "pnpm run lint && pnpm run test && pnpm run build && (cd apps/api && ./gradlew test) && (cd apps/proxy && ./gradlew test)",
  "gradleDirectory": "apps/api",
  "java": "25"
}
```

Her testes begge Gradle-appene. Ved separat CodeQL-analyse brukes bare `apps/api` for Java og Kotlin. Planen ser etter `gradlew` i roten, ellers ett nivå under `apps/` og `services/`. Sjekk at alle relevante delprosjekter faktisk bygges.

### Versjoner og øvrige innstillinger

| Felt | Virkning |
| --- | --- |
| `ref` | Full commit-SHA for Dependenator. Bruk [oppgraderingsguiden](migrering.md) ved versjonsbytte. |
| `java` og `gradleDirectory` | Java-versjon som tekst og relativ mappe for Gradle. Med Gradle-profilen kjøres bygget i denne mappen. |
| `command` | Én linje med bygge- og testkommandoer. Kreves bare for `pnpm` og kan også gis med `--command`. |
| `instructions` | Korte råd om appen, for eksempel hvilke tester som trenger en lokal database. |
| `network` | Ekstra domenenavn for vurderingen. Start med tom liste. |
| `allowNais` | `false` som standard. Ved `true` kan rettelser omfatte Nais-manifester. [Kontroller tilganger før fletting](sikkerhet.md). |
| `nightly` og `automerge` | [Nattkjøring](tidsplan.md) og [automatisk fletting](automerge.md) styres hver for seg. |

**Node og pnpm.** Forhåndsinstallasjonen og valideringen leser `.nvmrc` i roten, deretter `engines.node` i `package.json`. Uten begge brukes Node 24. Bruk for eksempel `26` i `.nvmrc` hvis det er versjonen dere bygger med. En versjon i `mise.toml` alene blir ikke lest. Selve vurderingsmiljøet har Node 24 for pnpm- og Next.js-profilene.

Dependenator bruker `pnpm/action-setup` og den låste versjonen fra `package.json`. Behold `pnpm-lock.yaml` i YAML-format. Oppdater den sammen med `packageManager` ved bytte av pnpm-versjon. Kontroller tilgangen til eventuelle private pakker i både vanlig CI og valideringen.

## Unnta genererte filer

Legg til de aktuelle stiene i `exclude-paths` under den eksisterende `github-actions`-oppføringen i `.github/dependabot.yml`. Behold andre unntak. Bruk bare linjene som svarer til filer dere har installert.

```yaml
exclude-paths:
  - ".github/workflows/dependenator.lock.yml"
  - ".github/workflows/dependency-validation.yaml"
  - ".github/workflows/dependenator-automerge.yaml"
```

Da kan dere [oppgradere hele oppsettet samlet](migrering.md). Dependabot fortsetter å oppdatere andre arbeidsflyter. Se [GitHubs regler for stier](https://docs.github.com/en/code-security/reference/supply-chain-security/dependabot-options-reference#exclude-paths) ved flere kataloger.

## Hvilke filer hører sammen?

Alle stiene er relative til `.github/`.

- `dependenator.json` inneholder teamets valg. Endre denne og kjør `sync`.
- `workflows/dependenator.md` og `workflows/dependenator.lock.yml` er kilden og den kompilerte arbeidsflyten for vurdering.
- `workflows/dependency-validation.yaml` bygger, tester og rapporterer for profiler med separat validering.
- `workflows/dependenator-automerge.yaml` styrer lesemodus eller aktiv fletting når dere har valgt det.
- `aw/dependenator.lock.json` inneholder kontrollsummer som hindrer utilsiktet overskriving.
- `aw/actions-lock.json` låser versjoner og kan deles med andre gh-aw-arbeidsflyter.

`check` kontrollerer lokale filer. Bekreft GitHub-tilganger, grenregler og faktisk kjøring i repoet. Kjør `node ../dependenator/bin/dependenator.mjs --help` for alle valgene.
