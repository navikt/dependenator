# Bytt fra eSyfo eller oppgrader

## Direkte overgang fra eSyfo

Bytt ett apprepo om gangen i én PR. Du kan gå rett fra dagens eSyfo-oppsett til Dependenator uten å oppgradere den gamle automerge-workflowen først. Den gamle må være stanset før nye referanser til Dependenator kommer inn.

### 1. Ta vare på dagens oppsett

Kjør fra appens rot med en gjennomgått utgivelse av Dependenator i nabomappen. Velg [profilen](agent.md#oppsett) fra dagens `dependency-validation.yaml`. Eksempelet bruker Next.js. Automatisk gjenkjenning kan foreslå vanlig pnpm selv om appen trenger `next`.

```sh
cli=../dependenator/bin/dependenator.mjs
profil=next
node "$cli" plan --profile "$profil" --automerge preview
```

Planen viser filer som må erstattes. Noter byggekommando, Java-versjon, Gradle-katalog, nettverk og egne testinstruksjoner. For monorepoer må du kontrollere at alle delprosjekter testes. Noter også åpne utkast med etiketten `copilot-fix`.

### 2. Stans gamle kjøringer

Deaktiver gammel automerge og gammel vurdering i GitHub Actions. Å sette `copilot-review: false` stopper bare review. La påbegynte kjøringer og tilhørende valideringer fullføre. Kontroller ventende jobber, gamle appgodkjenninger, auto-merge og merge-køen. Rydd opp før du fortsetter.

### 3. Bytt filene i samme PR

Fjern disse gamle filene under `.github/workflows/` fra arbeidskopien etter at du har tatt vare på tilpasningene.

- `dependabot-automerge.yaml` eller den lokale kalleren med annet navn
- `dependabot-copilot-fix.md` og `dependabot-copilot-fix.lock.yml`
- `dependency-validation.yaml` som installasjonen lager på nytt

Behold ordinær CI, deploy, `dependency-submission*.yaml`, teamets instruksjoner og `.github/aw/actions-lock.json`. Fjern bare gamle importfiler under `.github/aw/imports/` som ingen andre bruker.

```sh
node "$cli" init --profile "$profil" --automerge preview
```

Første forsøk viser manifestet og stopper for godkjenning. Kontroller kilder og pinner. Bruk de samme valgene igjen.

```sh
node "$cli" init --profile "$profil" --automerge preview --approve
```

Overfør nødvendige tilpasninger til `.github/dependenator.json`. Ved endringer kjører du `node "$cli" sync` og eventuelt `sync --approve` etter kontroll. Opprett etiketten `dependenator` og utvid eksisterende `exclude-paths` som i [hurtigstarten](../README.md#kom-i-gang). Behold andre unntak. Avslutt med `node "$cli" check` og gjennomgå alle endrede og nye filer før merge.

### 4. Kontroller overgangen

Kontroller at valideringen er aktiv i Actions etter merge. Skriv `/dependenator` på én åpen Dependabot-PR og bekreft at kommentaren gjelder riktig commit. Sjekk neste nattkjøring og kjør [automerge i lesemodus](automerge.md). Aktiver godkjenning først etter verifisering av app, miljø, påkrevde sjekker og merge-kø.

**Gjenbruk av teamets app.** Behold eksisterende app og botnavn. Kontroller først at appen har tilgang til repoet. Følg [oppsettet for teamets app](automerge.md#bruk-teamets-app) med appens Client ID og slug i miljøet `dependenator-automerge`. Det gamle miljøet `dependabot-automerge` og hemmeligheten `AUTOMERGE_APP_PRIVATE_KEY` brukes ikke av Dependenator. GitHub lar deg ikke lese en lagret hemmelighet tilbake. Bruk sikker nøkkelforvaltning og koordiner rotasjon med appens eier. Ikke tilbakekall nøkler som andre repoer fortsatt bruker.

Les tidligere rettelser på åpne utkast før du bestiller ny vurdering. Tidligere kommentarer og valideringer følger den gamle workflowen. Dependenator overtar dem ikke automatisk.

**Tilbakerulling** krever at du stanser nye kjøringer, venter på aktive jobber og kontrollerer kø og godkjenninger. Tilbakefør installasjons-PR-en før du aktiverer gamle workflows igjen. Gå gjennom eksisterende rettelser separat.

## Oppgrader Dependenator

Har dere en eldre pilot med to automerge-jobber og `DEPENDENATOR_AUTOMERGE`, må dere velge modus eksplisitt med `--automerge preview` på `plan` og `sync` under overgangen. Stans først eksisterende godkjenning. Fjern gamle variabler for kommentar og automerge etter oppgradering. Fullfør pågående valideringer først. Nye vurderinger bruker GitHub Actions. Se [valg av automerge](automerge.md) før dere aktiverer godkjenning igjen.

Hent og kontroller den nye utgivelsen i nabomappen. Oppdater alle referanser i samme PR fra appens rot.

```sh
ref=$(git -C ../dependenator rev-parse HEAD)
node ../dependenator/bin/dependenator.mjs plan --ref "$ref"
node ../dependenator/bin/dependenator.mjs sync --ref "$ref"
node ../dependenator/bin/dependenator.mjs check
```

Ved endret manifest må du kontrollere det før du bruker `sync --ref "$ref" --approve`. Uten ny `--ref` beholder `sync` eksisterende pinne. Kjør fra samme versjon av verktøyet som du vil ta i bruk.

Verktøyet kompilerer i en midlertidig mappe. Kontrollsummene i `.github/aw/dependenator.lock.json` beskytter genererte filer mot utilsiktet overskriving. Behold tilpasningene i `.github/dependenator.json` og krev review av både filer og kontrollsummer.

## Avinstaller

Deaktiver workflowene og avbryt ventende jobber. Kontroller køplass, appgodkjenninger og åpne utkast. Fjern filene som er oppført i `.github/aw/dependenator.lock.json` relativt til `.github/`, selve oversikten og `.github/dependenator.json` i én PR. Behold delte filer. Rydd egne unntak i Dependabot. Fjern appens tilgang og slett det dedikerte miljøet hvis ingen andre bruker det.
