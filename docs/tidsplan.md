[Dependenator](../README.md) / Tidsplan og forbruk

# Når blir en oppdatering behandlet?

Dependabot oppretter PR-ene. Dependenator vurderer dem og kan legge egnede oppdateringer i merge-køen. Tidene under følger `Europe/Oslo`. GitHub kan [forsinke planlagte kjøringer](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule).

| Tid | Hva skjer? |
| --- | --- |
| **00.30–01.47** | Anbefalt start for ordinære versjonsoppdateringer i Dependabot. Dere velger dager og intervall i hvert repo. |
| **03.23 og 05.23** | På hverdager kan hver kjøring starte én ny vurdering i repoet. |
| **07.17–15.47** | Aktiv automerge kontrollerer åpne PR-er hver halvtime på hverdager innenfor [åpningstiden](automerge.md#når-en-pr-blir-stående). |

Fordel gjerne repoene over flere minutter. For en eksisterende ukentlig oppdatering kan dere endre `schedule` under det aktuelle økosystemet i `.github/dependabot.yml`.

```yaml
schedule:
  interval: weekly
  time: "01:14"
  timezone: Europe/Oslo
```

Behold ønsket ukedag og øvrige innstillinger. Bruk `cronjob` for intervallet `cron`. Verktøyet foreslår en [tidsplan for Dependabot](https://docs.github.com/en/code-security/reference/supply-chain-security/dependabot-options-reference#schedule), men redigerer ikke filen.

**Hvorfor flere runder?** En PR kan stå i kø mens en annen endrer samme låsfil. Etter at Dependabot har løst konflikten og CI har testet den nye commiten, kan neste runde behandle den. [Sikkerhetsoppdateringer](https://docs.github.com/en/code-security/concepts/supply-chain-security/dependabot-security-updates) kan også komme utenom versjonsplanen.

## Hva velges om natten?

Velgeren venter på pågående CI. Blant aktuelle PR-er går den eldste først innenfor hver gruppe.

1. Mulige sikkerhetsrettelser.
2. Feil i CI og oppdateringer der en tidligere rettelse må gjenopprettes.
3. Andre endringer som krever gjennomgang, for eksempel en ny hovedversjon.

En etikett eller teksten i en PR kan påvirke rekkefølgen. Alle krav til godkjenning gjelder fortsatt. Manglende review alene starter ingen vurdering. Velgeren hopper vanligvis over ubehandlede utkast, commits fra andre brukere og grønne oppdateringer som oppfyller versjonsreglene for automerge. Det siste gjelder selv om automerge er slått av.

**Tidligere vurderte PR-er kan også bli oppdatert.** Nattjobben kan sette opptil ti PR-er til utkast. Ved konflikt kan den flytte en gren tilbake til den bekreftede Dependabot-commiten. Først sjekker den at bare botene har pushet, og at grenen fortsatt peker på forventet SHA. [Les om rettelser og ny kontroll](sikkerhet.md#hva-kan-endres).

En grønn nattjobb kan bety at ingen PR kvalifiserte. Les loggen for steget **Velg Dependabot-PR** i jobben `pre_activation`. Bruk [`/dependenator`](agent.md) hvis du vil be om en bestemt vurdering.

### Oppdatering av en delt arbeidsflyt

Hvis en grønn Dependabot-PR bare bytter SHA på én delt arbeidsflyt fra `navikt/dependenator` eller `navikt/teamesyfo-github-actions-workflows`, kan nattjobben sammenligne filene før den bestiller en vurdering. Den henter offentlige Git-objekter uten token.

Er filene identiske og selvstendige, får dere én kort kommentar med lenker til begge filene. Dette koster ingen modellkreditter. Teamet må fortsatt gå gjennom PR-en. Ved usikkerhet, endret innhold eller avhengighet av lokale filer fortsetter vanlig vurdering. Sikkerhetsoppdateringer og manuelle bestillinger beholder ordinær behandling.

### Nytt forsøk

Hvis en planlagt vurdering med separat validering stopper i aktiveringen, kan en senere nattkjøring bruke én ordinær plass på et nytt forsøk. Det krever en bekreftet nettverksfeil under opplasting av et artefakt, at modellen aldri startet, og at PR-en fortsatt har samme commit. En feil i tester, trusselkontroll eller selve vurderingen utløser ingen slik gjentakelse.

## Forbruk

| Aktivitet | Kreditter |
| --- | --- |
| Tom kø, lesemodus og automerge | Ingen modellkreditter |
| Vurdering med Sonnet 5.6 | Grense på 300 per vurdering |
| Trusselkontroll | Egen grense på 200 |

Vurderingen og trusselkontrollen bruker begge Sonnet 5.6. Begge får [GitHubs satser](https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing) fra malen så lenge prisene mangler i gh-aw. Faktisk forbruk varierer.

Standardplanen kan starte opptil to nye vurderinger per hverdag i hvert repo. Manuelle bestillinger kommer i tillegg. GitHub Actions bruker også kjøretid.

> [!WARNING]
> Verdien `max-daily-ai-credits: 1000` garanterer ingen døgnsgrense. Vurderingen startes med `workflow_dispatch`, også etter automatisk valg. [gh-aw hopper over døgnkontrollen for disse kjøringene](https://github.github.com/gh-aw/reference/cost-management/).

Kjør `gh aw logs dependenator --artifacts usage` fra apprepoet. Kontroller også forbruket i jobben for trusselkontroll før du summerer.

## Endre nattkjøringen

Kjør `node ../dependenator/bin/dependenator.mjs sync --no-nightly` for å beholde manuelle bestillinger. Bruk `sync --nightly` for å slå på nattkjøring igjen. Følg [oppskriften for endringer](migrering.md#endre-oppsettet). Endringen gjelder etter fletting.

Hvis nye kjøringer må stoppes straks, deaktiver **Dependenator** i Actions. Håndter aktive jobber separat. [Automerge](automerge.md) har en egen arbeidsflyt.

## Varsler uten en åpen PR

Kjør lokalt med en innlogget GitHub CLI-konto som kan lese sikkerhetsvarsler. Bytt ut reponavnene.

```sh
node ../dependenator/bin/dependenator.mjs alerts navikt/min-app navikt/mitt-api
```

Start med høyeste alvorlighetsgrad. Åpne varselet i **Security → Dependabot** og sjekk avhengighetskjeden. Hvis Dependabot ikke finner en sikker oppgradering, se om en annen PR allerede dekker rettelsen, eller om pakken som trekker inn avhengigheten må oppgraderes først.

Kommandoen leser fra GitHub og skriver en lokal oversikt. Den starter ingen vurdering, ignorerer `GH_TOKEN` og `GITHUB_TOKEN` og avviser kjøring i CI. Ved ufullstendige svar eller manglende tilgang får du en feil for det aktuelle repoet og avslutningskode 1. Behold rapporten lokalt.
