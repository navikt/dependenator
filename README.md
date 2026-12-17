<img src="docs/assets/dependenator.png" align="right" width="80" alt="">

# Dependenator

Dependenator undersøker hvordan en Dependabot-oppdatering påvirker koden din og kan rette byggefeil på samme gren. Du får [vurdering, testresultater og neste steg i én kommentar](docs/agent.md#hva-får-du-tilbake).

[Kom i gang](#kom-i-gang) · [Velg profil](docs/oppsett.md) · [Tolk en vurdering](docs/agent.md) · [Sett opp automerge](docs/automerge.md) · [Oppgrader](docs/migrering.md)

## Slik fungerer det

- **På forespørsel** kan du skrive `/dependenator` i en ny kommentar på en Dependabot-PR. Legg gjerne til et spørsmål om egen kode.
- **Om natten** prioriteres mulige sikkerhetsrettelser og feil i CI. Kl. 03.23 og 05.23 på hverdager starter [nattjobben](docs/tidsplan.md) høyst én ny vurdering per kjøring.
- **På dagtid** kan [automerge](docs/automerge.md) godkjenne urørte oppdateringer som oppfyller reglene, og legge dem i GitHubs merge-kø.

> [!IMPORTANT]
> **En vurdering kan endre kode og sette PR-en til utkast.** Gå gjennom diffen og sjekk at resultatet gjelder siste commit. Rettelser trenger menneskelig gjennomgang. Automerge er av som standard.

Nattjobben hopper vanligvis over grønne patch- og minoroppdateringer som oppfyller versjonsreglene. [Prøv automerge i lesemodus](docs/automerge.md#prøv-lesemodus) for å se hvilke PR-er dere kan slippe å godkjenne selv. Lesemodus krever ingen appnøkkel og endrer ingen PR-er.

## Kom i gang

Dere trenger Dependabot, GitHub Actions og tilgang til GitHub Copilot for agentiske arbeidsflyter. Les [hva som får lese og skrive i repoet](docs/sikkerhet.md) og [hva en vurdering koster](docs/tidsplan.md#forbruk). Dere trenger ingen egen GitHub App for vurdering og validering.

### 1. Hent verktøyet

Bruk Git, Node.js 24 eller nyere og innlogget [GitHub CLI](https://cli.github.com/). Installer [gh-aw](https://github.github.com/gh-aw/setup/cli/) hvis det mangler. Vi tester med versjon `v1.2.2`.

```sh
gh extension install github/gh-aw --pin v1.2.2
```

Kjør fra roten av apprepoet. Kommandoene henter siste uforanderlige [utgivelse](https://github.com/navikt/dependenator/releases) til en nabomappe. Har du allerede mappen, [velg versjon der](docs/migrering.md#velg-utgivelse).

```sh
tag=$(gh api repos/navikt/dependenator/releases/latest --jq 'select(.immutable == true) | .tag_name') &&
  test -n "$tag" &&
  git clone --depth 1 --branch "$tag" https://github.com/navikt/dependenator.git ../dependenator &&
  git -C ../dependenator switch --detach "refs/tags/$tag" &&
  node ../dependenator/bin/dependenator.mjs plan
```

### 2. Kontroller og opprett filene

Stopp ved feil. Les planen. Stemmer profilen og testene med det dere kjører i CI? [Velg en annen profil](docs/oppsett.md#velg-profil) hvis forslaget ikke passer. Løs eventuelle [filkonflikter](docs/migrering.md#bytt-fra-en-annen-arbeidsflyt) før du fortsetter.

```sh
node ../dependenator/bin/dependenator.mjs init
```

Første gang stopper `init` normalt ved «Kontroller endringene i gh-aw-manifestet». Gå gjennom kilder, versjoner og tilganger. Når du godtar dem, gjenta kommandoen med samme valg og `--approve`.

```sh
node ../dependenator/bin/dependenator.mjs init --approve &&
  node ../dependenator/bin/dependenator.mjs check
```

Vil dere starte med bare manuelle bestillinger? Legg til `--no-nightly` på `plan` og begge `init`-kommandoene. Dere kan [slå på nattkjøring senere](docs/tidsplan.md#endre-nattkjøringen).

### 3. Send én PR og prøv kommandoen

Opprett etiketten `dependenator` med `gh label create dependenator --color 17653A` hvis den mangler. [Unnta de genererte filene fra Dependabot](docs/oppsett.md#unnta-genererte-filer). Gjennomgå alle nye og endrede filer i `.github/` i én PR.

Når oppsettet er flettet, skriv en ny kommentar på en åpen Dependabot-PR som du har skrivetilgang til.

```text
/dependenator Sjekk om vi bruker API-et som er endret. Vis hvor det brukes og hvilke tester som dekker det.
```

Se etter en kommentar fra `github-actions[bot]`. For profiler med validering oppdateres den med resultatet for en bestemt commit. [Slik leser du kommentaren og følger opp feil](docs/agent.md).

---

[Oppsett og kommandoer](docs/oppsett.md) · [Tidsplan og sikkerhetsvarsler](docs/tidsplan.md) · [Sikkerhet](docs/sikkerhet.md) · [Meld sårbarhet](SECURITY.md) · [Utvikling og utgivelser](docs/utvikling.md)
