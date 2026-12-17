[Dependenator](../README.md) / Vedlikehold

# Oppgrader, endre eller fjern Dependenator

Bruk [hurtigstarten](../README.md#kom-i-gang) ved første installasjon. Har dere allerede `.github/dependenator.json`, bruker dere `sync`. Kjør kommandoene fra roten av apprepoet på en egen gren med ren arbeidskopi.

## Oppgrader Dependenator

### Velg utgivelse

Kontroller at `../dependenator` er en ren klone av [navikt/dependenator](https://github.com/navikt/dependenator). Se gjennom [utgivelsen](https://github.com/navikt/dependenator/releases) og endringene siden versjonen dere bruker. Kommandoene velger siste uforanderlige utgivelse. Stopp ved feil eller uventet commit.

```sh
tag=$(gh api repos/navikt/dependenator/releases/latest --jq 'select(.immutable == true) | .tag_name') &&
  test -n "$tag" &&
  git -C ../dependenator fetch origin tag "$tag" &&
  git -C ../dependenator switch --detach "refs/tags/$tag" &&
  git -C ../dependenator log -1 --oneline
```

### Oppdater apprepoet

Bruk verktøyet fra utgivelsen du valgte. Uten `--ref` beholder `sync` versjonen i konfigurasjonen.

```sh
ref=$(git -C ../dependenator rev-parse HEAD) &&
  node ../dependenator/bin/dependenator.mjs plan --ref "$ref"
```

Kontroller profil, kommandoer og filer som skal fjernes. Løs alle konflikter i planen. Hvis en generert fil er endret lokalt, sammenlign med siste godkjente versjon og ta vare på endringene før du gjenoppretter filen. La kontrollsummene stå.

```sh
node ../dependenator/bin/dependenator.mjs sync --ref "$ref"
```

Stopper `sync` ved et endret gh-aw-manifest, gå gjennom endringene. Kjør deretter samme kommando med `--approve` hvis du godtar dem. Fortsett først når `sync` har lyktes.

```sh
node ../dependenator/bin/dependenator.mjs check &&
  git status --short &&
  git diff --stat
```

Sjekk at `check` viser forventet SHA. Finn også arbeidsflyter dere vedlikeholder selv med `git grep -n 'navikt/dependenator/' -- .github/workflows`. Oppdater eventuelle separate referanser til samme SHA. Gå gjennom alle nye og endrede filer i én PR, inkludert manifest og kontrollsummer. Etter fletting, kontroller hvilken versjon som faktisk kjører i Actions.

## Endre oppsettet

Bruk samme versjon av verktøyet som `ref` i `.github/dependenator.json`. Endre [innstillingene](oppsett.md#tilpass-et-eksisterende-oppsett) der eller bruk flagg. Her slår vi av nattkjøring og beholder kommandoen i PR-er.

```sh
node ../dependenator/bin/dependenator.mjs plan --no-nightly
node ../dependenator/bin/dependenator.mjs sync --no-nightly
```

`plan` lagrer ingen valg. Gjenta flaggene ved `sync`, også ved eventuell godkjenning av manifestet. Avslutt med `check` og en PR som ved oppgradering.

## Bytt fra en annen arbeidsflyt

1. Ta vare på testkommandoer, verktøyversjoner og lokale tilpasninger. Velg en [profil](oppsett.md#velg-profil) som dekker de samme testene.
2. Deaktiver jobbene dere erstatter. Avklar aktive kjøringer, tidligere rettelser, appgodkjenninger og køplasser.
3. Fjern de gamle kallene og filer som bare de bruker i samme PR som det nye oppsettet. Behold ordinær CI, deploy og delte filer som `.github/aw/actions-lock.json`.
4. Følg [hurtigstarten](../README.md#kom-i-gang). Kontroller én vurdering på riktig commit. Test eventuell [automerge i lesemodus](automerge.md#prøv-lesemodus) før aktivering.

## Rull tilbake

Stans berørte arbeidsflyter i Actions og kontroller aktive jobber, godkjenninger og køen. Tilbakefør hele endrings-PR-en, inkludert kontrollsummer. Kjør `check` fra den tidligere versjonen og verifiser oppsettet før dere åpner igjen. Rettelser som allerede er pushet til andre grener, må vurderes separat. Ved [sentral automerge](github-app.md) endrer en eldre SHA i apprepoet ikke koden som kjører på Nais. Stans automerge og be driftsansvarlig fjerne tilgangen ved avvik. Ved et sikkerhetsavvik, følg [rutinen for hendelser](../SECURITY.md).

## Avinstaller

Stans jobbene som ved tilbakerulling. Fjern filene som er listet i `.github/aw/dependenator.lock.json` relativt til `.github/`, selve listen og `.github/dependenator.json`. Se etter separate kall. Rydd opp i egne unntak i Dependabot. Behold filer som deles med andre arbeidsflyter.

Trekk tilbake appens tilgang til repoet hvis ingen andre trenger den. Fjern dedikerte miljøer og hemmeligheter. Ved [sentral automerge](github-app.md) må driftsansvarlig også fjerne tilgangen.
