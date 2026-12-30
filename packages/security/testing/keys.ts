// AS CHAVES DO EMISSOR LOCAL — fixture declarada, e o guarda recusa que ela saia daqui.
//
// O plano é explícito: "chaves e certificados nunca são versionados", com UMA
// exceção nomeada — "o par de chaves de teste do emissor local é fixture
// declarada, vive sob packages/security/testing/ e o CI falha se for
// referenciada fora de configuração de teste". Este é esse arquivo, e o guarda
// que o mantém honesto é a regra "nothing-outside-tests-uses-the-test-issuer"
// do dependency-cruiser, com fixture negativa.
//
// POR QUE EXISTE UM EMISSOR LOCAL, já que há um Keycloak no compose. Porque o
// Keycloak é pesado e lento, e a §7.5 do plano decidiu tirá-lo do CAMINHO DE
// TESTE em vez de tolerar uma suíte que espera um realm subir. A divisão é
// honesta por uma razão concreta: o código do gateway é IDÊNTICO nos dois
// casos — muda só a URL do JWKS —, e há um teste que prova que as duas raízes
// de confiança NÃO são a mesma (ver "trust-roots.spec.ts"). Sem esse teste, a
// divisão seria um buraco com nome bonito.
//
// TRÊS PARES, E CADA UM EXISTE PARA UM CASO:
//
//   A — a chave corrente do emissor local. É ela que assina os tokens da
//       matriz de autorização.
//   B — a SEGUNDA chave do mesmo emissor. Ela está no JWKS junto com a A, e é
//       o que torna a rotação por "kid" verificável: um token assinado por B,
//       declarando o "kid" de B, é aceito sem nenhuma mudança no gateway.
//   X — a chave que NÃO está no JWKS. É com ela que se constroem a assinatura
//       inválida (assinar com X e declarar o "kid" de A) e o "kid" desconhecido.
//
// As chaves são RSA de 2048 bits, geradas uma vez e versionadas. Elas não
// protegem nada: assinam tokens de pacientes sintéticos num repositório
// público, e dizer isso aqui é mais honesto do que escolher 4096 bits para
// parecer sério.

/** Um par de chaves de fixture, com o `kid` pelo qual o JWKS o publica. */
export interface TestKeyPair {
  readonly kid: string
  readonly privateKeyPem: string
  readonly publicKeyPem: string
}

/** A chave corrente do emissor local: assina os tokens da matriz. */
export const TEST_KEY_A: TestKeyPair = {
  kid: 'local-issuer-a',
  privateKeyPem: `-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQCtx9z3QJFNEI45
r6x28rIfExI08zMH0s2XgRNkIyOhUIN2FHsa08gC/D+O172taKs5jDDYHwwtsHWr
h+LiMt84QvGsolR9nDL96gzhbMipkFstFFJ1m8xg1X5m1LUreFfTf1F6EQEtJFWL
xdK4emVu/MyD7pJNUjRGlyZqsLTJKFAG2vxFVCRSYGFudQrjJpRKdgCFq0/5WX3E
R5ikKngHQlHqqxIZTVXtnMuzZO+MC/+dxqi/7TgnmvnL+93aTbzbF2TWTXf0PtnX
hYQdMiWBgFB6i/YeqZHayzHQSPlONypeMc/mnGtY7umGlqj0gRSGx6T9/lY87z4b
xL2UdtFDAgMBAAECggEACiaGbZrD4fB5njz4oeoDJXWDtrwN2wMhJxxO+aZjymRd
iWQg3KxKHoKFY96OIbbfaXka0UTe/Tw1Y1OImRXHnA2s+BxzOvMIt3QYVIJ6Jg1c
hgGN33i+M1nFDFSYUHWzC5OAOtULcIuSw5tGd6gOjLEPcRVaTlHi48yoXcr8hFNR
x9QlVsaa2hYx/JznR5mpSut98EYhYXn0N/oei6cHTX3v5aOEHiA1HQWZLcQ8j3kM
AIAd8uTrz4uw7lbp1l8NPUjjKFdb4X0B9ZXLJz619acMost4gur5uWLMM91Ev/98
H2Z9IrY+SZqZar1No5kO8UacFSyRIrJtUY9lTg7moQKBgQDhQG3Yh2Je+6T/p6iX
n/mUKnTmIqM38PsKAK6H0x3kiOgk3CfIAbHV2ZC0Sm2I4zPG+dzm30YHTmMq+WV7
pzU/3OHq4yayRU6m7obIjyVCD62ogK1dKeD+JikQkhN+l8Hjg3t3zo8/6WxG9AsA
2Rpr6rdnLj5iTxU9wTwxFCtCXQKBgQDFgL8vURMZjk1u9sF9ZNF0cyUolIPWQNtD
N4mmO2jvNk+mh/+PiHjGneWw/75EcEtIUcgn3LdT3DGfmzmMYQvxEQ8xpFZfcNF5
FwWjaQKkjqVLkHdjS8GUN2g+OQcpCiu0mt88dfyEhjBPSiNOKnfgXI+/1Q5xtF4l
iZDq1RRoHwKBgQCjsdniMMkZc9E+BY6s2hJbTdt0X5m0DsmxRDuR86fWrHPgTaoP
XMPrQFg73ZbqkwrOwEh786iFqL7CvUm16hb1mUUJGRjHFz0IbXHAEN8nuhMe0Jys
hsG+kObo5u+J4SmDeMrij1dlP/JzQek5LY1Y/dNZBa9KbGRoY6Slmh2x9QKBgCJ5
AWXR4eKRCwT2PvmTElggDPlTStunwF2wIO+J6Rvvv+FSVZIJAQOx5biKOvyZGRrL
Y4NJrBoQEf1Iy7er7LisAJnqlETeXUGkehB2sMZmO4W/9oa3X1dugFxz+cL5Cn3g
llxoP6YmAeKlDxqCoR/hKBoUpwvDrrcgltHWVVSDAoGBAM5MzPkT/VfcM1I6KE+y
dY38oqTf1s9P1HrAIANhh0++Ml+opSI8H2b7o/OVcv5bjGDzn+WkCoxvy3l36PGZ
qXQ3xAs/munbnAoor1PJ4YWMgQ9WjZyxk/cTrey2NHNJzj3YmvUX+jjpdKFSmeLv
rOgWdPCfk4eeYZVgWHJf/0Vp
-----END PRIVATE KEY-----`,
  publicKeyPem: `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEArcfc90CRTRCOOa+sdvKy
HxMSNPMzB9LNl4ETZCMjoVCDdhR7GtPIAvw/jte9rWirOYww2B8MLbB1q4fi4jLf
OELxrKJUfZwy/eoM4WzIqZBbLRRSdZvMYNV+ZtS1K3hX039RehEBLSRVi8XSuHpl
bvzMg+6STVI0RpcmarC0yShQBtr8RVQkUmBhbnUK4yaUSnYAhatP+Vl9xEeYpCp4
B0JR6qsSGU1V7ZzLs2TvjAv/ncaov+04J5r5y/vd2k282xdk1k139D7Z14WEHTIl
gYBQeov2HqmR2ssx0Ej5TjcqXjHP5pxrWO7phpao9IEUhsek/f5WPO8+G8S9lHbR
QwIDAQAB
-----END PUBLIC KEY-----`,
}

/** A segunda chave do MESMO emissor. Está no JWKS, e é a rotação por `kid`. */
export const TEST_KEY_B: TestKeyPair = {
  kid: 'local-issuer-b',
  privateKeyPem: `-----BEGIN PRIVATE KEY-----
MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQCyOvNKpAixYDIy
1qMr8+VuYCe4lSNmJYLKxBMOU4caXuS3Dxm3TPI6kqc0C4hywrRqGMn1F6AIxZr2
9EMBj4J1D53y+sXj4F5uyFlRVhVbkJa1mFvzZAL/apWBMXnhyp9bwMfT7f+Y0y6K
hMKaaU2mNUlcTjD4w2hkg6fQyAxQpxloIyhvrJRlkMweG/pLT+cqzS+cGmKEUjVv
/LNZ5d0m2V/5rCjiEigoiexosKL9mONYhfV/gOoaZimhBC16C8opRjxQ8PBSSOcT
a/kEG31raOsJbwne//A/XRTr8gh7iQAEWKlW5xTE85aYebCERbeSuqcKZMK+Do+5
7S5nfU+VAgMBAAECggEAJXWm50/xJMitXEqI6oa9OLTcfFraIRCuu+u4fpkXKvd5
VjFGDCTPv3hNzK5E3Cvoi+kQX2M7B0TzBEcD40rUlkJ1RdmnqHSinGGfBi2T2RYb
Wuj+IHprd9/gstHhhk+WLUxoI3ag8y+ll0b+eMI7p/yIoe4sNEirwv550bOOBRAz
8isqFIkXkdgiF/MlHWpyV+DYFSs1QFwi0h6BzNnMC1BHfnNyOaq6zKhnfbVfqgCH
bea0qaUSCo7CzFDCdQn9YL0bmhjJ5C5/XZvX+OA5kBCzXjqcx9CNZVfIxCdvaFjS
rv88iRhiBhY0Cr80PBNzVYxDwX0NnN2A6zawFQhuoQKBgQDfL1JLWqYYgQQMHPUy
/lucDXfHlgNSOX3f/8Gja0EmJEcuUH1IwgUjEH7MckJOnw4ZYgG02FVY4E4mMNsA
G9J7KsLm4oC+aHnRreE4tP9TkOklMsPvzQR+6Ey2qhnS+2DHnsh0VNj2tMz/bRmn
TsIYKnMTj8mbm0RRTqs4buPMIQKBgQDMb4neDKwxsRVCzplx0g/Rd5JSG1GKGYsD
/z+j8JCw6XcpEyTt1G/d81QvmtN246zTIHmtH/Yw8o/wPOypqDQ8fimY2J0zIsen
NzuJ6P0lRX66hqdnNddYkVSaO8Nt6n+eGqNC2kZMhJMlPLhUt2GAZcq92CQCXu9T
YkiYT3x09QKBgBDBRLRTgdSlGuCt69qALfBxMmTRZj5uAn0mfir+ik2Ku61GbaFg
r3IKcvp2OXQdjLlrGiWxd/bMIBHN6SMA87Q7aZZbur6QqVSMcTQIooJrhpU8UmlW
QtgkKF4uNvIX3RQfX30cQY2D1T/3uM1OpFOcHDeDu+bqqR5RgZki+gcBAoGAFTFy
72wM5dHfzF8ylRQbw7FLn+tpFpHzUWTCqjIkLdLmIYH0kBs3xaCWF6FLTsXngrOZ
KZNoqEZdGaCXQDdJwwOpOEkscsKmQ/V73J4ksBp2Osv+yrpQKsRWKu8LIXfv5uoI
BsQuCXys7G1RBqdEGlVzIR8pDH3e/Zvwvqlu04kCgYAhYSvX1WAlGjpVAwa1QJ1W
zVkFQ31Vr/gM9Axsmau/DOy45pyYAxeEtRFfUXKl9KdgL6Qisvnp2qELC6BZJisH
Syg0y69w81pouEFD2oQyw8wdA3wWu2W6Nv1MwO1ZGGbYny38IR3FTX+RHKDcHqQs
RsZJWgG1PqYZN2TDQ7vTJA==
-----END PRIVATE KEY-----`,
  publicKeyPem: `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAsjrzSqQIsWAyMtajK/Pl
bmAnuJUjZiWCysQTDlOHGl7ktw8Zt0zyOpKnNAuIcsK0ahjJ9RegCMWa9vRDAY+C
dQ+d8vrF4+BebshZUVYVW5CWtZhb82QC/2qVgTF54cqfW8DH0+3/mNMuioTCmmlN
pjVJXE4w+MNoZIOn0MgMUKcZaCMob6yUZZDMHhv6S0/nKs0vnBpihFI1b/yzWeXd
Jtlf+awo4hIoKInsaLCi/ZjjWIX1f4DqGmYpoQQtegvKKUY8UPDwUkjnE2v5BBt9
a2jrCW8J3v/wP10U6/IIe4kABFipVucUxPOWmHmwhEW3krqnCmTCvg6Pue0uZ31P
lQIDAQAB
-----END PUBLIC KEY-----`,
}

/** A chave de FORA do JWKS. Assinatura inválida e `kid` desconhecido saem dela. */
export const TEST_KEY_X: TestKeyPair = {
  kid: 'local-issuer-x',
  privateKeyPem: `-----BEGIN PRIVATE KEY-----
MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQDIX1BJOJ0LSZ9A
Lqg5QinXisIqqS+G+DvQCCxbCB97icwajVFwZuijLtHtzyR6nF6QJdhJCxTbnOBZ
XjqP2qwi4xmrHRdh/+7XIeBoLj9eXDC9iF0thR4bDUaTdIOEO63F3P05kM/fhF8N
TtIAKuqm1V307p9/mfS2w5RriMEDT5vMlrRh8mkYqHzi2E6kInzZorVWyhzusuaW
FJrlF1r7T19AcyVynhrNib8V9gkOwLv8c606GH1IuaSC0in7QPLk7YMBuBN2l+qa
ylR/2OrSn3zACx+ym46bYXNyTmDLBtvXcz5nzZ0RzlcALwYUXqidJNNECfn2dOQ7
Oxw7UeptAgMBAAECggEACb1ESELVs1JBSNvbtmjGYuEuPeeaVUukkKCNE2GqMhWJ
E7NRxY5i+WeRsabzZXhLSmNkh2xf96rA5ucjHpHo8wsp2LzhwZQwlklhwH6a+umt
PtEtgkRpqbPz/b/YkqlZ8Xej4VPuHrWu7xUpNPPhEvnlBr5Ah3HCyM1p3e44P4Jd
kdpBDWT06nAvMpNQUqWDu3a/vVCcOEGXHFfaE+u5dRShr9OuUs6TCLKoo5S1gZQt
JcMMnzyDwhJbgvOse++wF011sUsmeoEQ/DOVHS3Oo4ClnrO255pwSSMzAknAFPRx
dB0o9jdFhjyJsk3+mXTLXQudOYuQncCzRAMMGgAI4QKBgQDlesJqeoy0YUn3f7R3
w87UJ+djNEeLGmpvNfsL1xyQSuVz5ybbI/yT0GSCOv/EiVtAk9YpUAIO2d5BoLpk
GENkHiw5b0XHsgSM+18hgfn5WjXrKIEUk6jibB/TF4Xfh0OGJz9ZBO4wTFhcyi3j
QjE713l0HEi70496s2NJJG2L/QKBgQDfh2f3KDXS+1loMbcTHMYRK11HR8+i1kRr
KlbXwyLnO+s0KX3xdy7R/KXVXgIItP9ceTHWLzCXIWq1g0nYUkfuu2Ehz8blxfp5
SWIsTOpUVWQNzo/SMpHDKaHPfT0VZkcEzBR3svogbLvcAbZTH7J7c5RJFSCU8bpg
MPwE/eNLMQKBgAMt7DulbwWgw3GWZ12xbNArrV0GgGdA+nCIAu5rEI4/O2absUIg
AYPaw0m6n4iNjqIaakEwRpcGFbo7C9oPK//bGynAjOrzYHTDltHUBy6ZPV4Atakf
Upuwe9Bk5wntydW1/X6yPsqUhDTk6DXZ2OzHU3t0WN2hVL+SdLGyu4HRAoGAJMqh
xyGcMlziq267Zm7u/vZ3RPtB5tiDrGvsnVjmDs9i+FP4Ad2PHEsMdKEjjpFUEsFz
/YAI7Gc4rCWu6ucoJdg7tZgAceNzRbFZclc6nqTrcgZUz9E5ArmAg6lme3Y5LEX2
/Hi+CMY86Ypymx31f7JXbuwGT921wo1tfdjYJ5ECgYB1AB90c6J4eoFKHW85mtZT
/si+HwrIots7aZbhjVTOI20yeyHbL0ZwBWp3a6ECNLmYeiwkcTdCBcC2dDgMgHw5
R79dXIgEYqHn0YyXy/vs9OiBu8sGZV3kzeYDGK3mmz+Uc54mPiY0/5gAq4ZCgz8s
1wd2Gue3rakANp8wZyPN2w==
-----END PRIVATE KEY-----`,
  publicKeyPem: `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAyF9QSTidC0mfQC6oOUIp
14rCKqkvhvg70AgsWwgfe4nMGo1RcGbooy7R7c8kepxekCXYSQsU25zgWV46j9qs
IuMZqx0XYf/u1yHgaC4/XlwwvYhdLYUeGw1Gk3SDhDutxdz9OZDP34RfDU7SACrq
ptVd9O6ff5n0tsOUa4jBA0+bzJa0YfJpGKh84thOpCJ82aK1Vsoc7rLmlhSa5Rda
+09fQHMlcp4azYm/FfYJDsC7/HOtOhh9SLmkgtIp+0Dy5O2DAbgTdpfqmspUf9jq
0p98wAsfspuOm2Fzck5gywbb13M+Z82dEc5XAC8GFF6onSTTRAn59nTkOzscO1Hq
bQIDAQAB
-----END PUBLIC KEY-----`,
}

/**
 * As chaves que o JWKS do emissor local PUBLICA — A e B, nunca X.
 *
 * A lista é literal e não um varrido do módulo: publicar X aqui faria o caso
 * negativo "kid desconhecido" passar a ser positivo, e nada ficaria vermelho.
 */
export const PUBLISHED_TEST_KEYS: readonly TestKeyPair[] = [TEST_KEY_A, TEST_KEY_B]
