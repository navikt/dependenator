# Test og versjonering

Bruk Node.js 24 eller nyere, Bash 5, moderne Ruby med Minitest og libyaml, Python 3, Git og jq. Kontroller arbeidsflyten fra produktets rot.

```sh
bash tests/test.sh
bash actions/automerge/selector/lockfile.test.sh
zizmor --offline --pedantic .github/workflows/ actions
node tests/compile.mjs
```

Den andre testen trenger npm og Corepack og henter offentlige pakker. De to siste bruker zizmor. Kompilering krever GitHub CLI med gh-aw. CI kontrollerer sjekksummen for kompilatoren og sikkerhetsverktøyet. Sju profilvarianter kompileres fra lokal importcache, skannes og kompileres på nytt uten filendringer. Den starter ingen Actions-jobb. Kompilatoren kan varsle om eksperimentell støtte for plugins. Kontroller genererte jobber og rettigheter ved oppgradering av gh-aw.

Velgeren og kontrollskriptene ligger i [actions/automerge/selector](../actions/automerge/selector/). [Agentworkflowen](../.github/workflows/shared/dependenator.md) og [valideringen](../.github/workflows/dependency-validation.yaml) bruker de samme installasjonsverktøyene. [Rapporten](../actions/dependency-validation-report/report.js) kjører i en separat jobb som bare leser resultater og PR-metadata. Ikke kjør PR-kode i denne jobben eller i automerge.

## CodeQL for produktet

[Test Dependenator](../.github/workflows/test.yaml) er produktets eneste CodeQL-oppsett (Advanced setup). Det kjører `security-extended` for GitHub Actions, JavaScript/TypeScript, Python og Ruby på PR-er, i merge-køen og ved push til `main`. Bare språkjobbene kan skrive til Code scanning. De sender samme rapport til Security som de kontrollerer lokalt. I merge-køen kontrolleres den midlertidige commiten bare lokalt. Ingen databaser lastes opp.

`Produktkontroll` krever fire fullførte analyser uten funn. Se språkjobben for regel, fil og linje. Nye spørringer testes når Dependabot oppdaterer den SHA-låste CodeQL-actionen. [Release](../.github/workflows/release.yaml) kontrollerer de seks jobbene i den aktuelle kjøringen og fire rapporter i Security for samme commit på `main`. Mangler en rapport, sjekk opplastingen i den aktuelle språkjobben og kjør den på nytt før release.

### Bytt fra Default setup

1. Slå av **Default setup** i **Settings → Advanced Security → CodeQL analysis** før du pusher endringen. Bekreft at `gh api repos/navikt/dependenator/code-scanning/default-setup --jq .state` gir `not-configured`. GitHub [avviser opplasting når Default setup er aktivt](https://docs.github.com/en/code-security/reference/code-scanning/sarif-files/troubleshoot-sarif-uploads/default-setup-enabled).
2. Bruk den eksisterende arbeidsflyten. Unngå å opprette en ekstra CodeQL-fil i veiviseren. Kontroller alle fire språkjobbene på PR-en.
3. Etter merge, åpne **Security → Code scanning → Tool status** og bekreft alle fire språk på siste `main`. Sjekk hvilken konfigurasjon eldre varsler tilhører før du følger dem opp.

## Før første publisering

1. Avklar synlighet og rettigheter til kildekoden. Gi eierteamet administrativ tilgang og bekreft at GitHub kjenner igjen [.github/CODEOWNERS](../.github/CODEOWNERS). Aktiver privat rapportering, secret scanning med push protection, dependency graph, sikkerhetsoppdateringer og Advanced setup som beskrevet over.
2. Beskytt `main` mot sletting og force-push. Krev PR, godkjenning fra kodeeier, ny godkjenning etter endringer og begge sjekkene `Produktkontroll` og `Kompiler profiler` fra GitHub Actions. Test håndhevingen med en vanlig PR. Hvis administratorer trenger å merge i unntakstilfeller, begrens unntaket i regelsettet til [For pull requests only](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/creating-rulesets-for-a-repository#granting-bypass-permissions-for-your-branch-or-tag-ruleset).
3. Aktiver [uforanderlige utgivelser](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases) før første tag. Begrens [miljøet](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments) `release` til grenen `main` og la **Required reviewers** stå av. Ved overgang fra manuell release, avbryt først eventuelle gamle kjøringer som venter på godkjenning.
4. Prøv reell import fra et annet repo med full SHA. Kontroller at [valideringsverktøyene](../actions/validation-tools/action.yaml) lastes fra samme versjon som workflowen med `$/`. Bare bygg og separat skanning sjekker ut appen. Verifiser at en flyttet PR-gren avvises før prosjektkode kjøres.

## Automatisk release

Ved push til beskyttet `main` kaller [Test Dependenator](../.github/workflows/test.yaml) [Release](../.github/workflows/release.yaml) etter grønne sjekker. Det gjelder også etter admin-merge. PR-er og merge-køen kan ikke publisere. Verifiseringen har lesetilgang. Bare publiseringsjobben får `contents: write` og den kjører ingen kode fra repoet.

- Første versjon er `v0.1.0`. Hver ny grønn commit som fortsatt er på toppen av `main` får neste patchversjon. Endre `SERIES` i `release.yaml` i samme PR som krever ny minor- eller hovedversjon. For eksempel gir `v0.2` neste gang `v0.2.0`.
- En nyere commit på `main` overtar publiseringen. En omkjøring på samme publiserte commit oppretter ingen ny versjon. Etter publisering kontrolleres uforanderlighet og at taggen peker til riktig commit.
- Ved en midlertidig feil, kontroller først om utgivelsen finnes. Kjør deretter **Re-run failed jobs** i **Test Dependenator** på siste `main`. En tagg uten tilsvarende utgivelse krever manuell avklaring. Ikke flytt taggen.
- Appene beholder sine låste referanser til teamet [oppgraderer](migrering.md#oppgrader-dependenator).

## Før en versjon tas i bruk

### Kvalitetskontroll av vurderingen

Bruk én reell vurdering med kjente kilder til å kontrollere innholdet. Se etter tre vanlige feil.

| Grunnlag | Hva kommentaren bør si |
| --- | --- |
| En metode ble offentlig, men brukes ikke av appen | Avgrens konklusjonen til kallene i appen. Et nytt API kan være bakoverkompatibelt. |
| En grønn testjobb har ingen rapport per test | Oppgi status og lenke. Ved behov, be om resultatet for den aktuelle testen. |
| En annen modul har en åpen PR for samme oppdatering | Kontroller diffen og lenk til eksisterende PR, også når den er et utkast. |

Kontroller også at en mislykket validering gir en synlig feil, og at kommentaren gjelder riktig commit. Sammenlign ord og kreditter på flere saker før du konkluderer om effekt.

### Teknisk kontroll

- Gå gjennom endringer i rettigheter, action-pinner, tillatte filer og nettverk. Kontroller at alle interne referanser peker på riktig produkt. Produktet forutsetter navnet `navikt/dependenator`.
- Kontroller at utgivelsen er uforanderlig, at taggen peker til den testede commiten, og at appene kan lese både actions og delt workflow.
- Prøv en reell installasjon i et testrepo. Kjør på nytt med samme innstillinger og sjekk at ingen filer endres. Test en grønn patch, en major som ikke trenger endringer og en PR med en reell CI-feil. Verifiser at ny head gjør et tidligere resultat ubrukelig.
- Kontroller at én kommando bare behandler én PR, at en bruker uten skrivetilgang ikke starter en vurdering, og at duplikater ikke gir nye publiseringer ved ny kjøring av feilede jobber.
- Verifiser automerge først i lesemodus og deretter med en isolert app. Prøv en påkrevd sjekk som ikke rapporterer. GitHub må nekte merge. Kontroller at godkjenningen trekkes tilbake og at køen faktisk kjører full CI før ordinær bruk.
