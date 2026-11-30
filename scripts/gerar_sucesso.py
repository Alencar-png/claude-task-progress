"""Gera sounds/sucesso.wav: o som que o task-progress toca quando o turno do Claude termina.

Um arpejo maior ascendente (Sol, Dó, Mi, Sol) com timbre de sino suave e um eco curto,
cerca de 1,4 s. Só biblioteca padrão:  python scripts/gerar_sucesso.py [saida.wav]
"""
import math
import struct
import sys
import wave
from pathlib import Path

TAXA = 44_100
DURACAO = 1.45  # segundos, com a cauda do eco
VOLUME = 0.04   # pico do arquivo, de 0 a 1 (0.04 ≈ -28 dB; 0.8, 0.2 e 0.08 ficaram altos demais)

# (início em s, frequência em Hz, ganho, decaimento em s)
NOTAS = [
    (0.00, 783.99, 0.55, 0.30),   # Sol5
    (0.09, 1046.50, 0.55, 0.30),  # Dó6
    (0.18, 1318.51, 0.55, 0.32),  # Mi6
    (0.27, 1567.98, 0.70, 0.65),  # Sol6, a nota que fica
]
# parciais do sino: (múltiplo da fundamental, ganho, quanto mais rápido some)
PARCIAIS = [(1.0, 1.0, 1.0), (2.0, 0.30, 1.8), (3.01, 0.10, 2.6), (4.2, 0.04, 3.5)]
ATAQUE = 0.006


def nota(t: float, freq: float, decai: float) -> float:
    if t < 0:
        return 0.0
    envelope_ataque = min(1.0, t / ATAQUE)
    soma = 0.0
    for multiplo, ganho, rapidez in PARCIAIS:
        soma += ganho * math.exp(-t * rapidez / decai) * math.sin(2 * math.pi * freq * multiplo * t)
    # leve vibrato de brilho para não soar sintético demais
    return envelope_ataque * soma * (1 + 0.015 * math.sin(2 * math.pi * 5.5 * t))


def gerar() -> list[float]:
    total = int(TAXA * DURACAO)
    seco = [0.0] * total
    for i in range(total):
        t = i / TAXA
        seco[i] = sum(g * nota(t - inicio, f, d) for inicio, f, g, d in NOTAS)

    # eco curto em duas batidas, para dar espaço
    saida = seco[:]
    for atraso_s, ganho in ((0.075, 0.28), (0.16, 0.14)):
        atraso = int(atraso_s * TAXA)
        for i in range(atraso, total):
            saida[i] += ganho * seco[i - atraso]

    # fade-out nos últimos 120 ms e normalização com folga
    fade = int(0.12 * TAXA)
    for i in range(fade):
        saida[total - fade + i] *= 1 - i / fade
    pico = max(abs(x) for x in saida) or 1.0
    return [VOLUME * x / pico for x in saida]


def main() -> None:
    destino = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parent.parent / 'sounds' / 'sucesso.wav'
    amostras = gerar()
    with wave.open(str(destino), 'wb') as arquivo:
        arquivo.setnchannels(1)
        arquivo.setsampwidth(2)
        arquivo.setframerate(TAXA)
        arquivo.writeframes(b''.join(struct.pack('<h', int(x * 32767)) for x in amostras))
    print(f'{destino} · {len(amostras) / TAXA:.2f} s')


if __name__ == '__main__':
    main()
