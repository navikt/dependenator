[Dependenator](../README.md) / Vurder en PR

# Fra Dependabot-PR til gjennomgang

Skriv `/dependenator` først i en **ny kommentar i PR-samtalen**. Bruk din egen GitHub-konto med skrivetilgang. Kommandoen virker også på utkast og tidligere vurderte PR-er. Å redigere en gammel kommentar starter ingen ny jobb.

Du kan be om en konkret undersøkelse.

```text
/dependenator Sammenlign testfeilen med main. Hvilken del av oppgraderingen utløser feilen?
```

Du kan også velge **Actions → Dependenator → Run workflow** på standardgrenen. Oppgi PR-nummeret og la `retry` stå tomt. Feltet brukes bare ved automatisk gjentakelse. Instruksen gjelder bare denne PR-en.

> [!IMPORTANT]
> Både en bestilling og en nattkjøring kan føre til en commit på Dependabot-grenen. En ny bestilling bruker [kreditter](tidsplan.md#forbruk) og får en egen kommentar.

## Hva får du tilbake?

Tenk deg at en ny hovedversjon endrer hvordan en tjeneste finner andre apper på Nais. En god vurdering viser om akkurat deres kode bruker den funksjonen. Her er et forkortet eksempel.

> **Klar for review** · Kontrollene besto uten kodeendring.
>
> **Endret av Dependenator** · Ingen endringer i denne vurderingen.
>
> **I koden** · Endringen gjelder oppslag på Nais. Bare eksempelappen bruker pakken. Den bygges som statiske sider og kjører på GitHub Pages.
>
> **Testet** · Alle 21 tester besto. Biblioteket og eksempelappen ble bygget.
>
> **Oppfølging** · Kontroller topp og bunn på eksempelsiden. Testene dekker ikke innlasting av dekoratøren.

**Endret av Dependenator** gjelder bare denne vurderingen. Har Dependenator pushet en rettelse, viser **Se rettelsen** forskjellen fra commiten den startet med til siste commit den la til, inkludert en eventuell låsfil. I den ferdige valideringsrapporten ser du også hvilke filer som ble endret. Hvis endringene ikke kan bekreftes, må du sjekke commitene selv.

Les først konklusjonen og sammenlign commiten i kommentaren med den siste i PR-en. Åpne **Vis alle kontroller** for detaljer om bygg, tester og CodeQL. Sjekk deretter fanen **Checks** for ordinær CI. «Ingen registrerte feil» gjelder bare sjekker som har rapportert.

| Status i kommentaren | Hva bør du gjøre? |
| --- | --- |
| **Klar for review** | Les diffen, særlig endringer i tester og bygg. Vent på påkrevde sjekker før godkjenning. |
| **PR-CI venter på godkjenning** | Se hva jobben kan kjøre og deploye. Godkjenn kjøringen i Actions hvis endringen er trygg. |
| **Trenger manuell oppfølging** | Les funnet selv om alle tester er grønne. Avklar for eksempel om en endret standardverdi påvirker produksjon. |
| **Valideringen er ufullstendig** | Åpne lenken til valideringen og finn første feil. Sjekk om samme feil finnes på standardgrenen. |
| **Må oppdateres** eller **Commit ikke bekreftet** | Sjekk om grenen har flyttet seg. Løs eventuell konflikt og kontroller den nye commiten. |
| **Venter på GitHub** | Vent til GitHub har beregnet om PR-en kan flettes. Kjør valideringen på nytt på samme commit. |

## Hva skjer underveis?

1. **Valg.** Dependenator sjekker at PR-en er åpen, kommer fra Dependabot i samme repo og går mot standardgrenen. Den registrerer hvilken commit vurderingen gjelder. [Nattkjøringen](tidsplan.md) velger én aktuell PR av gangen.
2. **Vurdering.** Dependenator undersøker kode, versjonsnotater og CI. Den kan foreslå en rettelse. Forslaget må gjennom [kontrollene før push](sikkerhet.md#hva-kan-endres).
3. **Validering.** Med separat validering settes PR-en til utkast mens en ny jobb sjekker siste commit, inkludert en eventuell rettelse i låsfilen. Resultatet erstatter ventestatusen i vurderingskommentaren.
4. **Gjennomgang.** En positiv vurdering, bestått validering og bekreftet konfliktfri PR kan gjøre utkastet klart til review. Teamet avgjør om rettelsen skal flettes. En ny commit gjør tidligere testresultater historiske.

Profilen `manual` bruker teamets egen CI. Etter en rettelse må en person velge **Ready for review**. Sørg for at CI reagerer på `ready_for_review`.

### Hvor sikkert er grunnlaget?

- **Versjonsnotater.** Dependenator ser etter utgivelser på GitHub. Ved Flyway-oppdateringer i Gradle kan den også hente [notater fra Redgate](https://documentation.red-gate.com/flyway/release-notes-and-older-versions/release-notes-for-flyway-engine). Kun tekst for de aktuelle versjonene tas med. Kontroller usikre API-endringer mot koden som faktisk brukes.
- **Tester.** En grønn jobb bekrefter at jobben besto. Se testrapporten når du trenger bevis for én bestemt test. Skill mellom lokale resultater, ordinær CI og validering etter en rettelse.
- **Andre PR-er.** Kommentaren kan vise inntil tre nærliggende Dependabot-PR-er, også utkast. Sammenlign versjonene i diffene før du lukker en overlappende PR.
- **Sikkerhetsmeldinger.** Ved én direkte oppgradering mellom eksakte versjoner av en støttet offentlig npm-pakke kan Dependenator slå opp kjente treff i [GitHub Advisory Database](https://github.com/advisories). Et treff sier ikke om sårbar kode er tilgjengelig i appen. Grupper, intervaller og andre økosystemer krever egen kontroll. [Finn også varsler som mangler PR](tidsplan.md#varsler-uten-en-åpen-pr).

## Vanlige problemer

**Kommandoen gir ingen kommentar.** Sjekk at oppsettet er flettet, at etiketten `dependenator` finnes, og at du skrev kommandoen i en ny PR-kommentar. Åpne steget **Velg Dependabot-PR** i jobben `pre_activation` i Actions. Se etter årsaken til at PR-en ble hoppet over.

**PR-en har fått ny commit.** Ved neste nattkjøring eller aktive automerge med teamets app kan en advarsel vises øverst i den eksisterende kommentaren. Den viser hvilken commit som ble kontrollert og hvilken PR-en nå peker på. Dependenator bruker den endelige commiten etter eventuelle rettelser og oppdatering av låsfil. Sammenlign alltid SHA selv, også mellom kjøringene. Be om en ny vurdering ved behov. Hvis Dependenator ber om det, skriv `@dependabot rebase` i en ny kommentar. Vent på oppdateringen og ny CI før du prøver igjen.

**Vurderingen startet ikke.** Ved en bekreftet, kortvarig nettverksfeil under opplasting før en automatisk vurdering kan [nattjobben prøve én gang til](tidsplan.md#nytt-forsøk). Se kjøringen før du bestiller en ny vurdering manuelt.

**PR-en har bare én commit, men kommentaren viser en annen.** Dependabot kan ha erstattet commiten ved rebase. Når Dependenator bekrefter samme oppgradering, samme endringer og grønn CI på den nye commiten, får du en merknad. Hvis noe er uklart, beholdes advarselen. Vurderingen gjelder fortsatt den opprinnelige commiten.

**Utkastet står igjen etter en CI-feil.** Etter en rebase kan nattjobben bestille én ny validering uten ny vurdering. Dette gjelder et utkast Dependenator selv opprettet, der bare ekstern CI feilet og samme patch- eller minoroppdatering nå har grønn CI. Ved en endret pnpm-låsfil må endringen i rotens `package.json` være identisk. Dependenator sjekker historikken og påkrevde sjekker på nytt før utkastet kan bli klart.

**CodeQL feiler på begge grener.** Når samme språk feiler på både utgangspunktet og PR-en, viser rapporten lenker til begge jobbene. Sammenlign første feil i hver. De kan ha ulike årsaker. Valideringen forblir ufullstendig til kontrollen består.

**CodeQL melder at Kotlin-versjonen er for ny.** Kontroller [støttede versjoner](https://codeql.github.com/docs/codeql-overview/supported-languages-and-frameworks/). Finn først ut om analysen kommer fra repoet eller [den separate valideringen](sikkerhet.md#codeql). Oppdater riktig oppsett når støtte finnes og kjør kontrollene på nytt. Behold kompilering av Kotlin.

**Gradle feiler etter en Ktor-oppdatering.** Finn første feil i **Bygg og test**. Undersøk versjonskrav, BOM og transitive avhengigheter, for eksempel med `./gradlew dependencyInsight --dependency ktor --configuration runtimeClasspath` i berørt modul.

## Oppsett

Se [profiler, testkommandoer og genererte filer](oppsett.md) for å endre hva som skal valideres. Hvis en grønn PR mangler godkjenning, se [hva som kan stoppe automerge](automerge.md#når-en-pr-blir-stående).
