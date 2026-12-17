# Fra Dependabot-PR til review

Velgeren sjekker åpne PR-er fra Dependabot mot standardbranchen. Den venter på pågående CI. Blant aktuelle PR-er kommer mulige sikkerhetsrettelser først, så feil i CI og tapte rettelser, deretter øvrige oppgraderinger. Eldste PR går først innen hver gruppe. Etiketter og standardteksten fra Dependabot er bare signaler for prioritering. Ingen av dem gir tillatelse til å flette. Den bruker ingen modell når køen er tom. Den tar med en rød sjekk, en feilet workflow eller en rød commit-status. En ventende godkjenning alene starter ingen analyse. Den behandler også oppdateringer utenfor versjonsreglene for automerge, selv når automerge er avslått.

1. Velgeren binder vurderingen til en bestemt commit. En PR fra en fork avvises. Automatikken hopper over fremmede commits og utkast som den ikke har behandlet.
2. Dependenator leser endringslogger, kode og resultater fra CI. Den vurderer om det er nok å oppdatere avhengigheten. Den kan foreslå og pushe en rettelse direkte på PR-branchen.
3. I profilene med validering blir PR-en et utkast. En separat workflow bygger, tester og kontrollerer siste commit, inkludert en eventuell lockfilcommit. Vurdering og resultat havner i samme kommentar. Grønn validering, positiv vurdering og bekreftet konfliktfri PR kreves for å gjøre den klar til review.
4. Les kommentaren og diffen. Kontroller særlig endringer i tester, bygg og tilgangsregler. Vanlige PR-sjekker kan vente på godkjenning i Actions etter en push. Godkjenn kjøringen når du har vurdert hva den kan kjøre og deploye. Rapporten lager ingen erstatningssjekker.

**Én kommentar per vurdering.** `github-actions[bot]` viser først at kontrollene venter. Resultatene, lenken til kjøringen og neste steg erstatter ventestatusen i samme kommentar. Ny validering av vurderingen oppdaterer resultatene der. En ny analyse får sin egen kommentar, slik at du kan se hvilken kjøring som publiserte hver vurdering. Profilen `manual` gir veiledning om CI i stedet for en automatisk validering.

Skriv `/dependenator` i en **ny** PR-kommentar for å prøve igjen. Skriv som personlig bruker med skrivetilgang. Kommandoen fungerer også på utkast og tidligere vurderte PR-er. En instruks kan ikke endre modell, filregler eller kjøre flere PR-er. I Actions kan du også starte én vurdering med PR-nummer.

## Sikkerhetsmeldinger

For utvalgte offentlige npm-pakker kan Dependenator sammenligne to eksakte versjoner med [GitHub Advisory Database](https://github.com/advisories). Oppslaget gjelder én direkte versjonsendring i en verifisert Dependabot-commit. Andre økosystemer, intervaller og grupper er utenfor denne kontrollen. Tomt resultat betyr at det mangler bekreftede treff. En offentlig sikkerhetsmelding alene viser ikke om appen er eksponert. Se [varsler uten PR](tidsplan.md) for lokal oppfølging med egen GitHub-konto.

## Slik leser du vurderingen

Les først statusen og hva endringen betyr for appen. Ved en fullført validering kan du åpne «Vis alle kontroller». Hvis noe feiler eller PR-CI venter på godkjenning, ser du kontrollene direkte. «Ingen registrerte feil» gjelder bare sjekker som allerede har rapportert. GitHub håndhever fortsatt kravene til fletting.

- **Testet** skiller lokale resultater fra jobber som allerede har kjørt for PR-en. For en røykprøve eller ende-til-ende-test kan vurderingen vise hvor mange Playwright-tester jobben rapporterte på PR-commiten eller en testfletting. En grønn jobb sier alene ingenting om hvilke enkeltstående tester som ble kjørt. Resultater fra før en rettelse gjelder den tidligere koden.
- **Oppfølging** beskriver usikkerhet og eventuelle manuelle steg. Dependenator kan vise til en annen åpen Dependabot-PR som dekker samme oppdatering. Den ser etter inntil tre nærliggende PR-er i samme økosystem, også utkast. Treff må bekreftes i diffen. Utvalget er ikke uttømmende.

Disse oppslagene bruker eksisterende lesetilgang. De gir bare bakgrunn for vurderingen. Verken en oppsummering fra en testlogg eller et treff i en annen PR kan erstatte validering, godkjenning eller påkrevde sjekker.

## Oppsett

Kjør `plan` først. For vanlig Gradle og pnpm med både test- og byggeskript foreslås en profil. Gjennomgå `.github/dependenator.json` i appen og kjør `sync` etter endringer. Rediger de genererte filene gjennom oppsettet.

| Profil | Verifisering |
| --- | --- |
| `gradle` | `./gradlew build` med Java 25. Bruk `java` for en annen versjon og `gradleDirectory` for et delprosjekt. |
| `gradle-unittest` | Samme bygg med Spring-profilen `unittest`. |
| `pnpm` | Bruker repoets pinnede pnpm og `command`. Kontroller at alle berørte delprosjekter testes. |
| `next` | For Next.js med pnpm, Vitest og `nais/envs/.env.dev`. Kjører typegenerering, typekontroll, lint, tester og bygg. |
| `next-demo` | Utvidelse for LPS-demo med egen røykprøve. |
| `manual` | Ved ukjent oppsett. Ingen separat validering. Etter push må en person sette PR-en klar til review. CI må lytte på `pull_request` med typen `ready_for_review`. |
| `off` | Bare automerge. Ingen modellkjøringer. |

For et kombinert pnpm- og Gradle-repo kan disse feltene se slik ut.

```json
{
  "profile": "pnpm",
  "gradleDirectory": "apps/api",
  "command": "pnpm run lint && pnpm test && (cd apps/api && ./gradlew test) && (cd apps/proxy && ./gradlew test)"
}
```

`gradleDirectory` velger Gradle-bygget for CodeQL. `command` må teste også øvrige delprosjekter. Bruk `instructions` til korte, repospesifikke byggeinstrukser. `network` utvider nettverkstilgang med eksplisitte domenenavn. Sett `allowNais` til `true` bare når teamet vil la Dependenator foreslå endringer i Nais-manifester. Standardinnstillingen avviser slike forsøk før push.

## Endringslogger

Dependenator ser etter versjonsnotater på GitHub og sammenligner berørte API-er når dokumentasjonen er ufullstendig. Ved oppgradering av Flyway i Gradle kan den hente [versjonsnotater for Flyway Engine](https://documentation.red-gate.com/flyway/release-notes-and-older-versions/release-notes-for-flyway-engine) før vurderingen. Forespørselen går til én fast adresse uten pålogging, omdirigering eller data fra repoet. Bare tekst fra det aktuelle versjonsintervallet blir tilgjengelig for vurderingen. Innholdet behandles som ubetrodde data. Rapporten viser til Flyways utgivelse på GitHub, som lenker videre til Redgate. Det beholder samme lenkefilter som ved andre oppdateringer.

Hvis en kilde mangler, skal kommentaren beskrive hva som er kontrollert og hva som fortsatt er usikkert. Testresultater og versjonsnotater svarer på ulike spørsmål.

## Forbruk

Hver planlagte kjøring velger høyst én ny PR. Med standardoppsettet betyr det inntil to automatiske vurderinger per hverdag. Resten av køen venter til neste kjøring. En tom kø starter ingen modell. Manuelle bestillinger med `/dependenator` eller Actions kommer i tillegg.

Opus 5.5 har en grense på 300 kreditter per vurdering og trusselkontrollen har sin egen grense på 200. [gh-aw hopper over døgnkontrollen ved `workflow_dispatch`](https://github.github.com/gh-aw/reference/cost-management/). Dette gjelder også når en tidsplan velger PR-en og starter vurderingen. Verdien `max-daily-ai-credits: 1000` gir derfor ingen garanti for samlet døgnforbruk. Actions-minutter kommer i tillegg.

For å pause automatisk behandling, sett `nightly` til `false` og kjør `sync`. For å stoppe nye kjøringer med en gang, deaktiver workflowen i Actions. Bruk `gh aw logs dependenator --artifacts usage` for å undersøke forbruk. Kontroller også trusselkontrollens egen logg før du summerer.

## Hva som kan endres

- Kildekode, tester, utvalgte konfigurasjonsfiler, Gradle-bygg og versjonskataloger er tillatt. Workflowfiler, wrapper, installasjonshooks og direkte endringer i lockfiler er sperret. En separat review før push er rådgivende. En menneskelig gjennomgang er fortsatt nødvendig.
- Symlenker, binærfiler og nye kjørerettigheter avvises. I rotens `package.json` er bare versjonsendring eller fjerning av eksisterende avhengigheter tillatt. Workflowen må kunne gjenskape opprinnelig lockfil før den lager en ny. Feiler dette, må et menneske oppdatere manifest og lockfil.
- For pnpm kontrolleres manifestene mot felles stamfar. Nye private pakkenavn, også transitive, krever manuell gjennomgang. Bare kjente pakkenavn og eksakte versjoner kan sendes til GitHub Packages i et isolert steg med lesetilgang. Installasjonen bruker den faktiske PR-lockfila uten token, installasjonsskript eller pnpm-hooks. Metadata, tarball og integritet for private pakker kontrolleres. pnpm 12 kan lese de allerede hentede metadataene fra en kortlivet lokal tjener. Kommandoene for bygg og tester kjører prosjektkode. npm har fortsatt krav om reproduserbar lockfil.
- Hvis en PR flytter seg under vurdering, må resultatet kontrolleres mot ny commit. Ved konflikt etter en automatisk rettelse kan køen sette branchen tilbake til Dependabots commit med kontroll av forventet head. Den prøver å gjenbruke rettelsen etter rebase. Egne endringer fra en person krever manuell oppfølging. Bruk `@dependabot rebase` når kommentaren ber om det.

## Når Kotlin eller Ktor stopper en oppdatering

- **CodeQL melder at Kotlin-kompilatoren er for ny.** Sjekk [støttede versjoner](https://codeql.github.com/docs/codeql-overview/supported-languages-and-frameworks/). Bruker appen egen CodeQL, oppdater den der. Ved separat skanning bruker Dependenator samme låste `linked`-versjon på begge revisjoner. Når en utgivelse med støtte er klar, [oppgrader med `sync --ref`](migrering.md#oppgrader-dependenator) og start en ny validering. Behold [kompilering av Kotlin](https://docs.github.com/en/code-security/reference/code-scanning/codeql/build-options-for-compiled-languages).
- **Gradle eller testene feiler etter en Ktor-oppdatering.** Les første feil i «Bygg og test». Kontroller versjonskrav, BOM og transitive avhengigheter med Gradles `dependencyInsight`. En Ktor-oppdatering alene betyr ikke at CodeQL mangler Kotlin-støtte.
