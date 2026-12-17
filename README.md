<img src="docs/assets/dependenator.png" align="right" width="90" alt="">

# Dependenator

Dependenator gjør Dependabot-PR-er klare til gjennomgang. GitHub Actions samler vurderingen og valideringen i én kommentar. Der ser du hva som er endret, hva det betyr for appen, hvilke tester som besto og hva du bør gjøre videre.

- **Om natten** vurderer Dependenator oppdateringer med feil i CI, majoroppdateringer og andre endringer som trenger et menneske. Den kan rette kode og tester direkte på Dependabot-branchen. Et menneske godkjenner rettelsene.
- **På forespørsel** gir `/dependenator` en ny vurdering av én PR. Du kan legge til en instruks, for eksempel `/dependenator Sjekk om oppgraderingen påvirker innloggingen`.
- **På dagtid** kan [valgfri automerge](docs/automerge.md) legge urørte, godkjente Dependabot-oppdateringer i merge-køen. Den er avslått ved installasjon.

Vurdering, rettelser, validering og forhåndsvisning av automerge fungerer uten egen GitHub App. Aktiv automerge krever enten teamets app eller tilgang til [sentral automerge](docs/github-app.md). Fellestjenesten er klargjort for pilot og krever egen godkjenning og utrulling.

## Kom i gang

Bruker dere eSyfos workflows for Dependabot i dag? Følg [direkte overgang](docs/migrering.md#direkte-overgang-fra-esyfo).

Bruk Node.js 24 eller nyere, GitHub CLI og [gh-aw](https://github.github.com/gh-aw/setup/cli/) (testet med 1.2.2). Repoet trenger Dependabot, GitHub Actions og tilgang til GitHub Copilot for agentiske workflows. Les [sikkerhetskravene](docs/sikkerhet.md) og klon en gjennomgått versjon av [navikt/dependenator](https://github.com/navikt/dependenator) ved siden av appen. Kjør fra appens rot.

```sh
node ../dependenator/bin/dependenator.mjs plan
node ../dependenator/bin/dependenator.mjs init
```

1. Kontroller testkommandoene fra `plan`. Første `init` viser manifestet og stopper for godkjenning. Sjekk kilder, versjoner og tilganger før du oppretter filene lokalt.

   ```sh
   node ../dependenator/bin/dependenator.mjs init --approve
   node ../dependenator/bin/dependenator.mjs check
   ```
2. Opprett etiketten med `gh label create dependenator --color 17653A` hvis den mangler. Legg følgende under den aktuelle `github-actions`-oppføringen i `.github/dependabot.yml`. Behold eksisterende unntak og fjern linjer for workflows du ikke installerer.

   ```yaml
   exclude-paths:
     - ".github/workflows/dependenator.lock.yml"
     - ".github/workflows/dependency-validation.yaml"
     - ".github/workflows/dependenator-automerge.yaml"
   ```

3. Gjennomgå endringene i én PR. Når de er på standardbranchen, skriv `/dependenator` i en åpen Dependabot-PR. Kontroller at kommentaren viser riktig commit og resultat før du godkjenner.

**Standardvalg** er Opus 5.5, inntil én ny vurdering per kjøring kl. 03.23 og 05.23 på hverdager (norsk tid) og ingen endringer i Nais-manifester. Legg til `--no-nightly` i begge `init`-kommandoene for kun manuelle vurderinger. Modellen og kredittgrensene er felles.

La Dependabot sjekke ordinære versjoner før nattjobbene. Se [anbefalt tidsplan og varsler uten PR](docs/tidsplan.md). Kjør `node ../dependenator/bin/dependenator.mjs alerts navikt/repo` lokalt med eksisterende lesetilgang til Security.

[Profiler, forbruk og feilsøking](docs/agent.md) · [Automerge](docs/automerge.md) · [Bytte fra eSyfo og oppgradere](docs/migrering.md) · [Utvikling og test](docs/utvikling.md) · [Meld sikkerhetsfeil](SECURITY.md)
