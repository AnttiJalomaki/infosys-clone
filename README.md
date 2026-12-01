# InfoSys paikallisesti

Beckhoff Information System toimii paikallisessa Next.js-palvelimessa. Selain käyttää alkuperäistä kehysrakennetta, valikkopuuta, tyylitiedostoja, artikkeleita ja kuvia. Englannin- ja saksankieliset sivut säilyttävät alkuperäiset URL-polut. Esimerkiksi `/content/1033/tcinfosys3/index.html` avaa TwinCAT 3:n englanninkielisen etusivun.

## Käynnistys

Tarvitset Bunin ja Node.js 24:n. Chromea käytetään kuvavertailussa.

```sh
bun install --frozen-lockfile
bun run build
bun run start
```

Avaa [paikallinen InfoSys](http://127.0.0.1:3080/). Kehityspalvelin käynnistyy komennolla `bun run dev` samaan porttiin.

## Sivujen tallennus

Beckhoff julkaisee TwinCAT 2:n ohjeita myös CHM-paketteina. Kummankin kielen Art-Net-paketista löytyi 18 nykyisen verkkokäsikirjan 23 artikkelipolusta. Kaikkien 18 artikkelin HTML erosi verkkoversiosta. Paikallinen kopio käyttää julkisesta InfoSysistä tallennettuja verkkovastauksia. [Beckhoffin englanninkieliset CHM-paketit](https://download.beckhoff.com/download/software/twincat/TwinCAT2/InfoSystem/1033/chm) · [Saksankieliset CHM-paketit](https://download.beckhoff.com/download/software/twincat/TwinCAT2/InfoSystem/1031/chm)

Ensimmäinen vierailu tallentaa tarvittavat vastaukset koneelle. Erillinen lataaja käy läpi julkiset sivukartat sekä artikkeleista ja valikoista löytyvät linkit, kuvat, tyylit ja liitteet. Lataaja asettaa etusijalle myös artikkelin toisen kieliversion, kun se löytyy Beckhoffin sivukartasta. Lataaja lukee lähdepalvelimen hakuvälin, jatkaa keskeytyksen jälkeen SQLite-jonosta ja yrittää tilapäisesti epäonnistunutta latausta myöhemmin uudelleen. Samansisältöiset tiedostot käyttävät yhteistä SHA-256-tiivisteellä nimettyä kopiota.

Lataaja hakee sivukartassa julkaistut käsikirjojen etusivut ennen tavallisten artikkelilinkkien läpikäyntiä. Näin myös vielä latautumassa olevan käsikirjan nimi löytyy paikallisella haulla heti, kun sen etusivu on tallessa. Artikkelin omat kuvat ja avattu valikko saavat etusijan. Paikallinen palvelin osaa näyttää artikkelin kehykset ja ensimmäisen valikkonäkymän tallennetuista sivupohjista. Lataaja tarkistaa osan näistä osoitepareista heti ja loput uusien sivujen jälkeen. Hidas tiedostosiirto voi jatkua taustalla, kun seuraavan pyynnön hakuväli on kulunut.

Kahdella kolmesta hakuvuorosta lataaja etsii tiedoston, jonka tallentaminen tuo artikkelin viimeisen puuttuvan kuvan, tyylin, valikon tai liitteen koneelle. Useita artikkeleita viimeistelevä tiedosto haetaan ensin. Joka kolmannella vuorolla lataaja jatkaa tavanomaista jonoa, jotta myös paljon kuvia sisältävät ohjeet etenevät. `bun run mirror status` näyttää, kuinka monen artikkelin suorat tiedostot ja avattu valikko ovat tallessa (`pagesWithAllDirectFiles`) ja kuinka monelta puuttuu yksi (`pagesMissingOneDirectFile`). Chrome tarkistaa sivun koko ulkoasun ja myös ajon aikana ladatut tiedostot erikseen.

Erätuonti hakee myös Beckhoffin julkisia HTML-sivuja sekä ZIP- ja PDF-liitteitä Internet Archiven ja Common Crawlin tallenteista. Se tarkistaa alkuperäisen osoitteen, HTTP-tilan, sisällön tiivisteen ja tallennusajan. Beckhoffin vastauksen `Last-Modified`-päivän täytyy vastata nykyisen sivukartan päivää. Tallenteen pitää olla tätä päivää uudempi. Hyväksytty artikkeli avautuu heti ja tulee paikalliseen hakuun. Liitteet avautuvat alkuperäisistä paikallisista osoitteistaan. Lataaja tarkistaa sen myöhemmin suoraan Beckhoffilta ja säilyttää tiedon molempien versioiden tiivisteistä. Kentät `pagesAwaitingSnapshotConfirmation` ja `downloadsAwaitingSnapshotConfirmation` kertovat suoraa tarkistusta odottavien sivujen ja liitteiden määrät. [Common Crawlin aineisto](https://commoncrawl.org/get-started) · [Internet Archiven CDX-hakemisto](https://github.com/internetarchive/wayback/tree/master/wayback-cdx-server)

InfoSysissä linkitetyt `download.beckhoff.com`-tiedostot latautuvat rinnakkain ohjesivujen kanssa. Kummankin palvelimen pyynnöt noudattavat sen omaa `robots.txt`-tiedostoa ja tilapäistä odotusaikaa. Latauspalvelimelta voi olla siirtymässä kaksi liitettä samaan aikaan.

Common Crawlin pakatun hakemiston tilalle lataaja voi lukea saman kokoelman julkisen CDX-hakemiston sivu kerrallaan. Jo luetun hakemistosivun tallenteet pääsevät tarkistukseen, vaikka palvelu aikakatkaisisi seuraavan sivun. Työaseman erätuonti yrittää epäonnistunutta hakemistoa uudelleen 15 minuutin kuluttua ja pidentää odotusta peräkkäisten virheiden jälkeen.

Suuri liite tallentuu levylle osissa. Lataaja odottaa seuraavaa dataa 90 sekuntia ja pitää tiedoston varattuna koko siirron ajan. Tiedosto tulee paikallisesti ladattavaksi, kun siirto on valmistunut. Esimerkiksi TwinCATin pikaohjeessa on linkki 2,20 gigatavun InfoSys-asennuspakettiin. [Pikaohjeen lataussivu](https://infosys.beckhoff.com/content/1033/tcquickstart/5281649931.html)

Artikkelin ja kansiokuvakkeen osoitteet voivat avata saman valikkopuun. Paikallinen palvelin löytää tallennetusta puusta Beckhoffin merkitsemän solmun ja säilyttää kansion korostuksen ja vierityskohdan. Näin tallennetun kansion voi avata myös ilman verkkoyhteyttä. Verkkokäytössä lataaja tarkistaa erikseen myös selaimessa avatun osoitteen alkuperäisen vastauksen.

Sama käsikirja voi esiintyä useassa valikon haarassa. Lataaja lukee haarojen tunnukset Beckhoffin omista artikkelilinkeistä ja tallentaa kunkin lisähaaran alkuperäisen valikon. Kun avaat tallennetun linkin, sen tunnus määrää paikallisessa näkymässä avautuvan haaran.

Artikkelissa linkitetty esimerkkiprojekti tai muu liite ladataan artikkelin yhteydessä. Kun linkin ja sivukartan kirjoitusasu eroavat esimerkiksi hakemiston alkukirjaimen osalta, lataaja tarkistaa kummankin osoitteen erikseen. Myös ohjeista suoraan linkitetyt Beckhoffin latauspalvelimen tiedostot avautuvat paikallisesti. Niiden osoitteet alkavat paikallisella palvelimella polulla `/_beckhoff-downloads/download/`. Esimerkiksi EL40xx-ohjeeseen linkitetyn PDF:n voi avata ilman verkkoyhteyttä, kun sen lataus on valmis. [EL40xx-ohje](https://infosys.beckhoff.com/content/1033/el40xx/1246762123.html)

```sh
bun run mirror index
bun run mirror snapshots &
bun run mirror crawl
wait
```

Komento `bun run mirror index` tarkistaa koko osoitelistan uudelleen julkiselta sivustolta. Jatkuva lataus tekee saman kerran vuorokaudessa sekä ennen tyhjän jonon sulkemista. Uusi lista tulee voimaan, kun lataaja on lukenut kaikki sen sivukartat. Ensimmäisen luetteloinnin jälkeen lisätyt ja listalta poistuneet osoitteet tarkistetaan ennen vanhan luettelon vielä lataamattomia sivuja. Kun Beckhoff muuttaa tallennetun dokumentin muokkauspäivää, lataaja tarkistaa dokumentin ja sen upotetut tiedostot uudelleen. Sivukartasta poistuneen dokumentin tila tarkistetaan sen alkuperäisestä osoitteesta. Edellinen tallenne on käytettävissä haun ajan.

Komento `bun run mirror status` näyttää sivukartan yksilöllisten osoitteiden määrän, tallennetut sivut ja jäljellä olevan jonon. Joulukuun ensimmäisen päivän 2026 iltapäivityksessä oli 309 472 yksilöllistä osoitetta. Niistä 300 324 oli HTML-osoitteita ja 9 148 ladattavien tiedostojen osoitteita. Viiden sekunnin hakuvälillä sivukartan osoitteiden läpikäynti kestää vähintään noin 18 vuorokautta. Sivukartan ulkopuoliset valikot ja kuvat kasvattavat aikaa. [Julkinen sivukartta](https://infosys.beckhoff.com/sitemap.xml) · [Lähdepalvelimen hakuväli](https://infosys.beckhoff.com/robots.txt)

Tämän koneen latauspalvelu käyttää komentoa `bun run mirror watch`. Jonon tyhjennyttyä se odottaa Chromen myöhemmin löytämiä tiedostoja ja tarkistaa julkisen sivukartan edelleen kerran vuorokaudessa.

Lataaja tarkistaa kerran vuorokaudessa sivukartan yhteydessä myös englannin- ja saksankielisen uutissivun sekä niillä julkaistut InfoSysin RSS-syötteet. Lataaja lukee uutisten HTML-kuvaukset ja tallentaa esikatselukuvat, syötteen tunnuskuvan ja linkitetyt ohjeet paikallista käyttöä varten. Beckhoffin jakelupalvelin voi palauttaa samasta RSS-osoitteesta eri päivän uutiset tavalliselle selaimelle ja pakkaamatonta vastausta pyytävälle lukijalle. Lataaja tallentaa molemmat vastaukset. Paikallinen palvelin valitsee sisällön lukijan `Accept-Encoding`-otsakkeen perusteella. Tarkistin kirjaa puuttuvat osoitteet latausjonoon ja vertaa kummankin vastauksen sekä sen viittaamat kohteet erikseen. [Englanninkieliset uutiset](https://infosys.beckhoff.com/content/1033/rss/bkinfosys_news.htm) · [Saksankieliset uutiset](https://infosys.beckhoff.com/content/1031/rss/bkinfosys_news.htm)

Komento `bun run mirror check` tarkistaa tallennettujen tiedostojen pituudet ja SHA-256-tiivisteet. Arkiston sijainti on `data/`. Sen voi valita ympäristömuuttujalla `INFOSYS_DATA_DIR`. Komento `INFOSYS_OFFLINE=1 bun run start` käynnistää palvelimen lukemaan yksinomaan tallennettua sisältöä. Puuttuva tallenne saa HTTP-tilan 503. Git sisältää sovelluksen, lataajan ja tarkistustyökalut.

Selain saa ladattavan tiedoston koon jo vastauksen otsakkeista. Esimerkiksi PDF- ja ZIP-tiedostoista voi pyytää osan tavuvälillä, jolloin keskeytyneen latauksen voi jatkaa samasta kohdasta.

## Haku

Haku, tulosten sivutus, suodattimet ja täydennysehdotukset käyttävät yksinomaan tämän koneen SQLite FTS5 -indeksiä. Englannin- ja saksankielisen hakulomakkeen tyylit, kuvat ja jQuery-kirjastot toimitetaan sovelluksen mukana. Haku toimii ilman verkkoyhteyttä jo tyhjässä asennuksessa. Ensimmäiset hakutulokset ilmestyvät, kun koneelle on tallennettu hakua vastaavia dokumentteja. [Beckhoffin hakulomake](https://infosys.beckhoff.com/search/default.aspx?lg=en)

Indeksi kattaa tallennetut HTML-sivut ja PDF-tiedostot. Popplerin `pdftotext` mahdollistaa myös PDF-tiedostojen tekstisisällön haun. Indeksin voi muodostaa uudelleen olemassa olevista tiedostoista komennolla `bun run mirror reindex`.

Myös vanhojen hakuosoitteiden pyynnöt käsitellään tällä koneella. Tallentamattomasta hakuosoitteesta palvelin palauttaa paikallisen 503-vastauksen.

## Pikselivertailu

Tarkistin avaa alkuperäisen osoitteen ja paikallisen osoitteen saman Chrome-version erillisissä istunnoissa, vierittää artikkelin läpi ja vertaa kaikkien kuvapisteiden RGBA-arvoja. Paikallisen näkymän ulkopuoliset verkkopyynnöt estetään vertailun ajaksi. Puuttuva kuva, eri kokoinen artikkeli tai yksikin poikkeava pikseli näkyy tuloksessa.

```sh
bun run verify --warm --save / /index.htm /content/1033/tcinfosys3/index.html
bun run verify --viewport=390x844 --save /
bun run verify:flows --warm
bun run verify --all --resume --headless --reference=archive --out=reports/corpus
```

`--warm` avaa paikallisen sivun kerran ennen offline-testiä, jotta sen tallenteet ehtivät levylle. Oletusarvoinen vertailukohde yksittäisille sivuille on julkinen sivusto. Tarkistin käyttää molemmissa näkymissä samaa JPEG-dekoodausta ja harmaasävyistä tekstinpehmennystä. Se piirtää kuva-alueet kokonaisina suorittimella. Chromen tavallisella piirrolla saman Beckhoffin SVG-piirustuksen kaksi ruutukaappausta voivat erota toisistaan muutaman värisävyn osalta. `--renderer=native` käyttää Chromen tavallista piirtoa. `--save` säilyttää myös onnistuneiden vertailujen kuvat.

`verify:flows` vertaa kansion avaamista, artikkelin valintaa ja kielenvaihtoa julkiseen sivustoon. Hakusanalla TwinCAT se tarkistaa paikallisen tulosmäärän, sivutuksen ja artikkeliin siirtymisen ilman verkkoyhteyttä.

Upotetun videon latauspalkki riippuu yhteyden nopeudesta. Kun artikkeli lataa aluksi vain videon metatiedot ja näyttää selaimen omat säätimet ilman kansikuvaa, tarkistin toistaa videon äänettömästi loppuun. Se vertaa ensimmäistä, keskimmäistä ja viimeistä videoruutua sekä kestoa ja kuvan kokoa. Artikkelin kuvakaappauksessa video on kelattu alkuun ja ääniasetus palautettu. [TwinCAT Visionin video-ohje](https://infosys.beckhoff.com/content/1033/tf7xxx_tc3_vision/5404066827.html)

Julkiseen sivustoon vertaava Chrome lisää löytämänsä uudet osoitteet latausjonoon. Tällä työasemalla julkisten sivujen vertailu toimii ikkunallisessa Chromessa. Esimerkiksi HMI Engineeringin etusivu palautti Chromen taustatilassa HTTP-tilan 403. Tallennettujen sivujen vertailu toimii myös taustatilassa. Lataaja tallentaa lähdevastauksen tavut alkuperäisessä merkistössä. Hakulomakkeen vertailu tallentaa tyhjän lomakkeen ja sen vaihtuvat ASP.NET-tiedostot samasta sivulatauksesta. [HMI Engineeringin etusivu](https://infosys.beckhoff.com/content/1033/te2000_tc3_hmi_engineering/index.html)

Kokoelman tarkistus toistaa Beckhoffin alkuperäiset sivut Chromessa lähdeosoitteilla ja vertaa niitä paikalliseen sovellukseen. Se tarkistaa myös dokumenttipyynnön HTTP-tilan. Beckhoffin 404- ja 410-sivuista tarkistetaan sekä virhekoodi että ulkoasu. Liitelinkeistä tarkistetaan paikallinen kohdeosoite, kohdeikkuna ja mahdollinen latausnimi. Sivu odottaa tarkistuksessa, kunnes sen linkittämät liitteet on tallennettu. Kuvista, tyyleistä, skripteistä ja muista tiedostoista verrataan mediatyyppiä, pituutta ja SHA-256-tiivistettä. Tekstitiedostossa sallittu muunnos on sivuston omien linkkien ohjaus paikalliseen osoitteeseen. Uudelleenohjauksista verrataan lisäksi kohdeosoitetta.

Joidenkin vanhojen kieliosoitteiden virhesivu lataa itsensä toistuvasti. Tarkistin vertaa kummankin Chromen osoitteita ja HTTP-tiloja siihen asti, kun sama virhe on toistunut kolmesti peräkkäin. Sitten se tarkistaa ladattujen dokumenttien ja skriptien tavut ja vertaa virhesivun ulkoasua niin, että sivun skriptit ovat latauksen ajan pois käytöstä. Raportissa nämä tapaukset tunnistaa arvosta `repeating-error-document`.

Puuttuvat lähdevastaukset lisätään latausjonoon. Raportin `awaitingSitemapCapture` laskee puuttuvat sivukarttaosoitteet ja `awaitingLinkedCapture` muista linkeistä löytyneet puuttuvat osoitteet. `awaitingRevalidation` laskee tallennetut osoitteet, joiden päivitys odottaa lähdevastausta. `awaitingPageDependencies` kertoo, montako tallennettua sivua odottaa vielä esimerkiksi kuvaa tai valikkoa. Kuvaparit, erotuskuvat ja raportit tallentuvat `reports/`-hakemistoon. Keskeytynyt tarkistus jatkuu `--resume`-valinnalla. Hyväksytty sivu tarkistetaan uudelleen, kun sen lähdevastaus, käytetty tiedosto, sovellus, vertailuohjelma, selainversio tai ikkunakoko vaihtuu. Pelkkä erätuonnin latausjärjestyksen muutos säilyttää aiemmat kuvavertailut.

## Tämän työaseman palvelut

Tässä hakemistorakenteessa käyttäjäkohtaiset systemd-palvelut pitävät sivuston ja lataajan käynnissä. Ajastin käynnistää kokoelman vertailut 15 minuutin välein. Chrome tarkistaa sivut sekä 1366 × 900 että 390 × 844 pikselin ikkunassa. Kummallakin koolla on oma tarkistusraporttinsa ja jatkokohtansa. Tilanteen näkee seuraavilla komennoilla.

```sh
systemctl --user status infosys-clone-web infosys-clone-crawl infosys-clone-snapshots.timer infosys-clone-audit.timer
journalctl --user -u infosys-clone-crawl -f
cat reports/corpus/summary.json reports/corpus-mobile/summary.json
```

Toisessa samanrakenteisessa työpuussa palvelut voi ottaa käyttöön näin.

```sh
systemctl --user link "$PWD/systemd/infosys-clone-audit.service" "$PWD/systemd/infosys-clone-audit-mobile.service" "$PWD/systemd/infosys-clone-snapshots.service"
systemctl --user enable --now "$PWD/systemd/infosys-clone-web.service" "$PWD/systemd/infosys-clone-crawl.service" "$PWD/systemd/infosys-clone-audit.timer" "$PWD/systemd/infosys-clone-snapshots.timer"
systemctl --user start --no-block infosys-clone-snapshots.service
```
