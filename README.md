# Cara Connect Astrocade MCP ke Muse

Dokumentasi ini berdasarkan pengalaman nyata menyambungkan Astrocade MCP ke
Muse pada 19 Desember 2026. Hasil akhirnya: koneksi berhasil, 24 tool
Astrocade terbaca, dan daftar 13 game akun creator terbaca lewat
`list_my_games`.

Di dokumentasi ini hostname proxy ditulis sebagai `mcp.domainmu.com`.
Ganti dengan subdomain milikmu sendiri. Contoh nyata yang dipakai saat itu
adalah `mcp.al-warid.web.id`.

## 1. Latar masalah

Astrocade menyediakan MCP server resmi di:

```text
https://mcp.astrocade.com/mcp
```

MCP itu memakai OAuth 2.0 dengan scope `creator`, PKCE S256, dan
`token_endpoint_auth_method: none`. Masalahnya, endpoint OAuth Astrocade
terbelah ke dua domain:

| Endpoint | URL asli |
|---|---|
| Authorize | `https://www.astrocade.com/oauth/authorize` |
| Token | `https://astrocade-api-prod.com/v3/oauth/token` |
| Register (dynamic client registration) | `https://astrocade-api-prod.com/v3/oauth/register` |
| Revoke | `https://astrocade-api-prod.com/v3/oauth/revoke` |
| MCP resource | `https://mcp.astrocade.com/mcp` |

Custom connector OAuth di Muse mensyaratkan semua endpoint OAuth berada
di domain issuer yang sama atau subdomain-nya. Karena token, register, dan
revoke berada di `astrocade-api-prod.com` sedangkan issuer-nya
`www.astrocade.com`, pendaftaran custom connector langsung ditolak dengan
pesan:

```text
token_url is on a host outside issuer_domain.
A provider whose OAuth endpoints span domains cannot be set up here.
```

Jadi Astrocade MCP tidak bisa disambungkan ke Muse secara langsung.
Solusinya adalah proxy satu domain di hostname milik kita sendiri.

## 2. Solusi: proxy satu domain

Buat Cloudflare Worker di subdomain kita, misalnya
`https://mcp.domainmu.com`, yang menerbitkan ulang metadata OAuth dan
meneruskan request ke Astrocade:

```text
Muse
  |
  |  OAuth + MCP ke satu hostname: mcp.domainmu.com
  v
Cloudflare Worker (proxy, domain kita)
  |-- GET  /.well-known/oauth-protected-resource[/mcp]  -> metadata lokal
  |-- GET  /.well-known/oauth-authorization-server      -> metadata lokal
  |-- GET  /oauth/authorize  --302--> www.astrocade.com/oauth/authorize
  |-- POST /oauth/token      -------> astrocade-api-prod.com/v3/oauth/token
  |-- POST /oauth/register   -------> astrocade-api-prod.com/v3/oauth/register
  |-- POST /oauth/revoke     -------> astrocade-api-prod.com/v3/oauth/revoke
  `-- /mcp                   -------> mcp.astrocade.com/mcp
```

Dari sudut pandang Muse, semua endpoint berada di satu hostname, jadi
aturan satu-domain terpenuhi. Dari sudut pandang Astrocade, yang datang
tetap request OAuth dan MCP biasa.

Perilaku tiap route:

| Route proxy | Perilaku |
|---|---|
| `GET /.well-known/oauth-protected-resource` dan `.../oauth-protected-resource/mcp` | Metadata: resource `https://mcp.domainmu.com/mcp`, authorization server `https://mcp.domainmu.com`, scope `creator`, bearer lewat header |
| `GET /.well-known/oauth-authorization-server` (juga `.../oauth-authorization-server/mcp` dan `/.well-known/openid-configuration`) | Metadata issuer `https://mcp.domainmu.com`, semua endpoint OAuth di hostname yang sama, PKCE S256, auth method `none` |
| `GET /oauth/authorize` | Redirect 302 ke `www.astrocade.com/oauth/authorize`. Query diteruskan persis, kecuali parameter `resource` diganti dari `https://mcp.domainmu.com/mcp` menjadi `https://mcp.astrocade.com/mcp` karena itu resource yang dikenal Astrocade |
| `POST /oauth/token` | Body dan content-type diteruskan ke endpoint token Astrocade. Nilai `resource` proxy di body diganti resource asli |
| `POST /oauth/register` | Diteruskan ke endpoint register Astrocade, dengan penyesuaian payload dan respons (lihat jebakan nomor 2) |
| `POST /oauth/revoke` | Diteruskan apa adanya |
| `/mcp` (semua method) | Diteruskan ke `https://mcp.astrocade.com/mcp` dengan header `Authorization`, `Content-Type`, `Accept`, `Mcp-Session-Id`, dan `MCP-Protocol-Version`. Respons di-stream apa adanya supaya SSE aman. Tanpa header `Authorization`, proxy membalas 401 dengan header `WWW-Authenticate` yang menunjuk metadata proxy dan scope `creator` |
| Path lain | 404. Method yang salah di route yang dikenal: 405 |

## 3. Prasyarat

1. Akun Astrocade creator yang mau disambungkan.
2. Domain sendiri yang zone-nya ada di Cloudflare, supaya bisa membuat
   subdomain `mcp.domainmu.com` sebagai custom domain Worker.
3. Akun Muse, untuk mendaftarkan custom connector dan klik Allow.
4. Node.js bila deploy memakai Wrangler CLI, atau cukup browser bila deploy
   lewat dashboard Cloudflare / Cloudflare connector Muse.

## 4. Kode Worker

Kode lengkapnya satu file JavaScript tanpa dependensi. Versi yang terbukti
bekerja ada di `src/index.js` (sekitar 330
baris) beserta test lokal di `test/`.
Kalau memakai domain sendiri, satu-satunya yang wajib diganti adalah
konstanta origin di bagian atas file:

```js
const PROXY_ORIGIN = "https://mcp.domainmu.com";
```

Bagian penting yang tidak boleh hilang saat menulis ulang:

1. **User-Agent upstream.** Setiap request proxy ke Astrocade (token,
   register, revoke, dan `/mcp`) harus mengirim header `User-Agent`,
   misalnya `astrocade-mcp-proxy/1.0 (+https://mcp.domainmu.com)`.
   Alasannya di jebakan nomor 1.
2. **Resource rewrite.** Parameter `resource` di authorize dan body token
   diganti ke `https://mcp.astrocade.com/mcp`.
3. **Melengkapi respons registrasi.** Respons register Astrocade dilengkapi
   echo metadata termasuk `scope: "creator"` sebelum dikembalikan ke Muse.
   Alasannya di jebakan nomor 2.
4. **401 + `WWW-Authenticate`** untuk `/mcp` tanpa token.
5. **Upstream terkunci.** Host tujuan ditulis tetap di kode, bukan diambil
   dari request. Ini yang membedakan proxy ini dari open proxy.

Jalankan test lokal sebelum deploy:

```sh
cd astrocade-mcp-muse-proxy
npm test
```

## 5. Deploy

### Cara A — Wrangler CLI

`wrangler.toml` berisi nama Worker dan route custom domain:

```toml
name = "astrocade-mcp-proxy"
main = "src/index.js"
compatibility_date = "2025-12-01"

routes = [
  { pattern = "mcp.domainmu.com", custom_domain = true },
]
```

Lalu:

```sh
npx wrangler login    # akun Cloudflare pemegang zone domainmu
npx wrangler deploy
```

Dengan `custom_domain = true`, Cloudflare otomatis membuat DNS record dan
sertifikat untuk `mcp.domainmu.com` saat deploy, selama zone-nya ada di
akun yang sama.

### Cara B — Dashboard Cloudflare

1. Workers & Pages → Create → Worker, beri nama `astrocade-mcp-proxy`.
2. Edit code, tempel isi `src/index.js`, lalu Deploy.
3. Worker → Settings → Domains & Routes → Add → Custom domain →
   `mcp.domainmu.com`. Tunggu status aktif dan sertifikat terbit.

### Cara C — Cloudflare connector di Muse

Kalau akun Cloudflare sudah terhubung ke Muse, minta Muse men-deploy
Worker dan memasang custom domain-nya lewat connector itu. Cara inilah yang
dipakai pada contoh nyata, dan tidak perlu membuka dashboard sama sekali.

## 6. Verifikasi proxy sebelum connect

```sh
curl https://mcp.domainmu.com/.well-known/oauth-authorization-server
curl https://mcp.domainmu.com/.well-known/oauth-protected-resource/mcp
curl -i https://mcp.domainmu.com/mcp
```

Yang harus terlihat:

- Metadata authorization server: issuer `https://mcp.domainmu.com`,
  endpoint authorize/token/register/revoke semua di hostname yang sama,
  PKCE S256, auth method `none`, scope `creator`.
- Metadata protected resource: resource `https://mcp.domainmu.com/mcp`,
  authorization server `https://mcp.domainmu.com`.
- `/mcp` tanpa token: **401** dengan header `WWW-Authenticate`.

Uji juga registrasi client-nya. Registrasi publik tanpa secret adalah
langkah normal OAuth:

```sh
curl -i -X POST https://mcp.domainmu.com/oauth/register \
  -H 'Content-Type: application/json' \
  -d '{
    "redirect_uris": ["https://agent.meta.ai/api/hatch/oauth/callback"],
    "grant_types": ["authorization_code", "refresh_token"],
    "response_types": ["code"],
    "token_endpoint_auth_method": "none",
    "scope": "creator",
    "client_name": "Muse"
  }'
```

Hasil yang benar: **201** dan respons JSON memuat `"scope": "creator"`.

## 7. Daftarkan custom connector di Muse

Minta Muse mendaftarkan custom connector OAuth dengan nilai berikut
(ganti hostname-nya dengan milikmu):

| Field | Nilai |
|---|---|
| provider | `astrocade-mcp` |
| api_hosts | `mcp.domainmu.com` |
| auth_scheme | `oauth2_code` |
| issuer_domain | `mcp.domainmu.com` |
| authorization_url | `https://mcp.domainmu.com/oauth/authorize` |
| token_url | `https://mcp.domainmu.com/oauth/token` |
| registration_url | `https://mcp.domainmu.com/oauth/register` |
| revoke_url | `https://mcp.domainmu.com/oauth/revoke` |
| resource | `https://mcp.domainmu.com/mcp` |
| scopes | `creator` |
| token_endpoint_auth_method | `none` |

Muse akan memberikan link setup. Klik link itu, login ke Astrocade, lalu
klik **Allow**. Setelah itu koneksi tersimpan di Muse dan Muse bisa
memanggil MCP lewat `https://mcp.domainmu.com/mcp`.

Bukti berhasil pada contoh nyata: `list-tools` mengembalikan 24 tool
Astrocade (baca game, buat/edit game, generate aset, publish), dan
`list_my_games` membaca 13 game akun creator yang login.

Catatan: jangan pernah menempel token, client secret, atau password di chat.
Alur OAuth di atas tidak membutuhkannya; kredensial disimpan Muse dan
tidak pernah ditampilkan ke agent.

## 8. Jebakan nyata dan troubleshooting

Tiga jebakan berikut benar-benar terjadi dan masing-masing menghasilkan
gejala yang sama di permukaan: halaman setup Muse menampilkan
"Something went wrong. The provider rejected the automatic app
registration."

### Jebakan 1 — API Astrocade menolak request tanpa User-Agent

API gateway Astrocade membalas `403 {"message":"Forbidden"}` untuk request
tanpa header `User-Agent`. Subrequest Cloudflare Worker secara default
tidak mengirim User-Agent, jadi POST register yang diteruskan proxy selalu
403, dan Muse menampilkannya sebagai registrasi ditolak.

Perbaikan: proxy selalu mengirim `User-Agent` pada request upstream.
Buktinya: registrasi yang sama langsung ke Astrocade dari mesin biasa
berhasil 201, dari Worker tanpa User-Agent 403, dari Worker dengan
User-Agent 201.

### Jebakan 2 — Respons registrasi Astrocade tidak meng-echo scope

Registrasi ke Astrocade sebenarnya berhasil 201, tetapi responsnya hanya
memuat `client_id`, `client_name`, `redirect_uris`, `client_id_issued_at`,
`token_endpoint_auth_method`, `grant_types`, dan `response_types`.
Field `scope` tidak dikembalikan. Klien dynamic client registration yang
ketat, seperti Muse, memperlakukan respons tidak lengkap itu sebagai
registrasi ditolak.

Perbaikan: proxy melengkapi respons 201 dengan echo metadata yang diminta
request, termasuk `scope: "creator"`, tanpa mengubah `client_id` dari
Astrocade. Proxy juga hanya meneruskan field registrasi yang dikenal dan
mengisi default grant/response/auth-method/scope bila kosong.

### Jebakan 3 — Kegagalan registrasi ter-cache per sesi link setup

Setelah dua perbaikan di atas terverifikasi live (registrasi uji lewat
proxy 201 lengkap), klik link setup yang sama tetap menampilkan error yang
sama. Pencatat sementara di proxy membuktikan request registrasi Muse
tidak pernah sampai ke Worker sama sekali, dan firewall Cloudflare tidak
memblokir apa pun. Penolakan terjadi di sisi Muse sebelum request
dikirim, tampaknya karena kegagalan pertama ter-cache untuk sesi/spec link
yang sama.

Perbaikan: daftarkan ulang dengan spec yang benar-benar baru, yaitu
provider slug baru dan issuer domain baru. Pada contoh nyata, percobaan
dengan provider `astrocade` dan issuer_domain domain induk gagal berulang,
lalu provider `astrocade-mcp` dengan issuer_domain `mcp.al-warid.web.id`
langsung berhasil sampai halaman Allow.

### Tabel error

| Gejala | Penyebab yang terbukti / dugaan kuat | Perbaikan |
|---|---|---|
| `token_url is on a host outside issuer_domain` saat mendaftarkan connector | Endpoint OAuth Astrocade lintas domain, Muse menolaknya | Pakai proxy satu domain seperti dokumen ini |
| "provider rejected the automatic app registration", registrasi uji lewat proxy juga 403 | Request upstream tanpa `User-Agent` | Tambahkan header `User-Agent` di semua request proxy ke Astrocade |
| Error registrasi yang sama, registrasi uji 201 tetapi respons tidak memuat `scope` | Respons registrasi Astrocade tidak lengkap untuk klien ketat | Lengkapi echo metadata termasuk `scope` di respons proxy |
| Error registrasi yang sama, padahal registrasi uji lewat proxy 201 lengkap dengan scope | Kegagalan ter-cache per sesi/spec link setup; request tidak sampai ke Worker | Daftarkan ulang dengan provider slug dan issuer_domain baru |
| Login dan Allow berhasil, tetapi panggilan `/mcp` pertama 401 | Token kedaluwarsa/dicabut, atau token tidak terpasang di request | Pastikan helper memasang kredensial, lalu reconnect (bagian 10) |
| Metadata 404 | Worker belum ter-deploy atau custom domain belum aktif | Cek deploy dan status custom domain, ulangi verifikasi bagian 6 |
| `/mcp` tanpa token membalas selain 401 | Route proxy salah | Perbaiki route `/mcp`: tanpa `Authorization` harus 401 + `WWW-Authenticate` |

Cara membedakan jebakan 1–3 tanpa menebak: uji registrasi lewat proxy
dengan curl seperti bagian 6. Kalau 403, itu jebakan 1. Kalau 201 tanpa
`scope`, itu jebakan 2. Kalau 201 lengkap tetapi link setup tetap error,
itu jebakan 3.

## 9. Keamanan

- Proxy tidak menyimpan token, kode OAuth, atau kredensial apa pun, dan
  tidak me-log body request maupun header `Authorization`.
- Host upstream dikunci tetap di kode (`www.astrocade.com`,
  `astrocade-api-prod.com`, `mcp.astrocade.com`). Proxy tidak menerima
  URL tujuan dari pemanggil, jadi bukan open proxy. Path di luar daftar
  route dibalas 404 dan method dibatasi per route.
- Token hanya lewat: Muse mengirim bearer token ke proxy, proxy
  meneruskannya ke MCP Astrocade. Siapa pun yang bisa memanggil proxy
  tetap butuh token Astrocade yang sah untuk mendapat apa pun selain
  metadata publik dan 401.
- Scope yang diminta hanya `creator`, sesuai scope resmi Astrocade MCP.
- Kredensial hasil OAuth disimpan oleh Muse, bukan di Worker, bukan di
  file, dan tidak pernah ditampilkan di chat.
- Kalau proxy tidak lagi dipakai, hapus Worker dan custom domain-nya di
  Cloudflare, dan cabut akses aplikasi di akun Astrocade bila tersedia.

## 10. Reconnect saat token kedaluwarsa

Grant `refresh_token` diteruskan proxy apa adanya, jadi selama refresh
token masih sah koneksi memperbarui dirinya sendiri. Bila panggilan MCP
mulai membalas 401/403 padahal request terbukti membawa kredensial, token
kemungkinan kedaluwarsa atau dicabut. Minta Muse reconnect custom
connector dengan nilai yang sama seperti bagian 7 dan opsi reconnect,
lalu klik Allow lagi di Astrocade.

Kalau reconnect gagal di langkah registrasi padahal proxy sehat
(registrasi uji curl 201 lengkap), terapkan jebakan 3: gunakan provider
slug dan issuer_domain yang baru.

Setelah reconnect, buktikan lagi dengan panggilan baca yang aman, misalnya
`list-tools` lalu `list_my_games`, sebelum melakukan perubahan apa pun ke
game. Publish game hanya atas permintaan eksplisit pemilik akun, karena
publish bersifat publik.

## Ringkasan satu menit

1. Astrocade MCP tidak bisa langsung connect ke Muse karena endpoint
   OAuth-nya lintas domain.
2. Deploy Cloudflare Worker proxy di `mcp.domainmu.com` yang menerbitkan
   metadata OAuth satu domain dan meneruskan authorize/token/register/
   revoke/`/mcp` ke Astrocade.
3. Pastikan proxy mengirim `User-Agent` upstream dan melengkapi `scope`
   di respons registrasi.
4. Verifikasi metadata 200, registrasi uji 201 dengan scope, `/mcp` tanpa
   token 401.
5. Daftarkan custom connector OAuth di Muse dengan nilai bagian 7, klik
   link setup, login Astrocade, klik Allow.
6. Kalau error registrasi berulang padahal proxy terbukti sehat, ganti
   provider slug dan issuer_domain, lalu coba lagi.
