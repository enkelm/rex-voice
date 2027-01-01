package audio

import (
	"encoding/binary"
	"math"
	"os"
	"path/filepath"

	"github.com/enkelm/rex-voice/internal/types"
)

const (
	cueSampleRate    = 24000
	cueChannels      = 1
	cueBitsPerSample = 16
)

type toneNote struct {
	startSec    float64
	durationSec float64
	freqStart   float64
	freqEnd     float64
	glideSec    float64
	gain        float64
	attackSec   float64
	harmonic2   float64
	harmonic3   float64
	decayRate   float64
}

func renderCueNotes(totalDurationMs int, notes []toneNote, targetPeak float64) []byte {
	totalSamples := int(math.Round((float64(totalDurationMs) / 1000.0) * cueSampleRate))
	mix := make([]float64, totalSamples)

	for _, n := range notes {
		startIdx := max(0, int(math.Round(n.startSec*cueSampleRate)))
		noteSamples := int(math.Round(n.durationSec * cueSampleRate))
		endIdx := min(totalSamples, startIdx+noteSamples)

		attackSec := n.attackSec
		if attackSec <= 0 {
			attackSec = 0.008
		}
		h2 := n.harmonic2
		if h2 == 0 {
			h2 = 0.16
		}
		h3 := n.harmonic3
		if h3 == 0 {
			h3 = 0.03
		}
		decayRate := n.decayRate
		if decayRate <= 0 {
			decayRate = 6.5
		}
		freqEnd := n.freqEnd
		if freqEnd == 0 {
			freqEnd = n.freqStart
		}
		glideSec := n.glideSec
		if glideSec <= 0 {
			glideSec = n.durationSec
		}

		var phase float64
		denom := float64(max(1, noteSamples-1))
		for i := startIdx; i < endIdx; i++ {
			t := float64(i-startIdx) / cueSampleRate
			progress := float64(i-startIdx) / denom

			freq := n.freqStart
			if freqEnd != n.freqStart && glideSec > 0 {
				g := min(1.0, t/glideSec)
				eased := 0.5 - 0.5*math.Cos(math.Pi*g)
				freq = n.freqStart + (freqEnd-n.freqStart)*eased
			}

			phase += (2 * math.Pi * freq) / cueSampleRate

			attackEnv := 1.0
			if t < attackSec {
				attackEnv = 0.5 - 0.5*math.Cos((math.Pi*t)/max(1e-6, attackSec))
			}
			decayEnv := math.Exp(-decayRate * t)
			tailFade := 1.0
			if progress > 0.85 {
				tailFade = 0.5 * (1 + math.Cos((math.Pi*(progress-0.85))/0.15))
			}
			env := attackEnv * decayEnv * tailFade

			overtoneDecay := math.Exp(-decayRate * 1.6 * t)
			sample := math.Sin(phase) + h2*overtoneDecay*math.Sin(2*phase) + h3*overtoneDecay*math.Sin(3*phase)
			mix[i] += sample * env * n.gain
		}
	}

	var maxAbs float64
	for _, v := range mix {
		if a := math.Abs(v); a > maxAbs {
			maxAbs = a
		}
	}
	scale := 0.0
	if maxAbs > 0 {
		scale = targetPeak / maxAbs
	}

	pcm := make([]byte, totalSamples*2)
	for i, v := range mix {
		norm := max(-1.0, min(1.0, v*scale))
		s := int16(math.Round(norm * 32767.0))
		binary.LittleEndian.PutUint16(pcm[i*2:i*2+2], uint16(s))
	}

	return BuildWavBuffer(pcm, WavFormat{
		SampleRate:    cueSampleRate,
		NumChannels:   cueChannels,
		BitsPerSample: cueBitsPerSample,
	})
}

func GenerateCueWav(cue types.CueName) []byte {
	switch cue {
	case types.CueInfo:
		return renderCueNotes(200, []toneNote{
			{startSec: 0, durationSec: 0.195, freqStart: 659.25, freqEnd: 880, glideSec: 0.045, gain: 1.0, attackSec: 0.008, harmonic2: 0.14, harmonic3: 0.02, decayRate: 9.0},
		}, 0.24)
	case types.CueSuccess:
		return renderCueNotes(280, []toneNote{
			{startSec: 0, durationSec: 0.15, freqStart: 523.25, gain: 0.9, attackSec: 0.007, harmonic2: 0.18, harmonic3: 0.03, decayRate: 9.5},
			{startSec: 0.09, durationSec: 0.185, freqStart: 783.99, gain: 1.0, attackSec: 0.007, harmonic2: 0.16, harmonic3: 0.03, decayRate: 7.5},
		}, 0.25)
	case types.CueDone:
		return renderCueNotes(240, []toneNote{
			{startSec: 0, durationSec: 0.12, freqStart: 440, gain: 0.88, attackSec: 0.006, harmonic2: 0.15, harmonic3: 0.02, decayRate: 11.0},
			{startSec: 0.08, durationSec: 0.155, freqStart: 659.25, gain: 1.0, attackSec: 0.006, harmonic2: 0.15, harmonic3: 0.02, decayRate: 9.0},
		}, 0.24)
	case types.CueWarn:
		return renderCueNotes(260, []toneNote{
			{startSec: 0, durationSec: 0.105, freqStart: 349.23, gain: 0.95, attackSec: 0.006, harmonic2: 0.22, harmonic3: 0.05, decayRate: 12.0},
			{startSec: 0.135, durationSec: 0.12, freqStart: 349.23, gain: 1.0, attackSec: 0.006, harmonic2: 0.22, harmonic3: 0.05, decayRate: 10.5},
		}, 0.26)
	case types.CueError:
		return renderCueNotes(280, []toneNote{
			{startSec: 0, durationSec: 0.13, freqStart: 329.63, gain: 0.92, attackSec: 0.007, harmonic2: 0.2, harmonic3: 0.04, decayRate: 10.0},
			{startSec: 0.105, durationSec: 0.17, freqStart: 261.63, gain: 1.0, attackSec: 0.008, harmonic2: 0.18, harmonic3: 0.03, decayRate: 8.5},
		}, 0.26)
	case types.CuePrompt:
		return renderCueNotes(320, []toneNote{
			{startSec: 0, durationSec: 0.11, freqStart: 587.33, gain: 0.85, attackSec: 0.006, harmonic2: 0.16, harmonic3: 0.03, decayRate: 11.5},
			{startSec: 0.085, durationSec: 0.115, freqStart: 880, gain: 0.95, attackSec: 0.006, harmonic2: 0.14, harmonic3: 0.02, decayRate: 10.5},
			{startSec: 0.175, durationSec: 0.14, freqStart: 987.77, gain: 1.0, attackSec: 0.006, harmonic2: 0.12, harmonic3: 0.02, decayRate: 9.0},
		}, 0.24)
	default:
		return renderCueNotes(200, []toneNote{
			{startSec: 0, durationSec: 0.195, freqStart: 659.25, freqEnd: 880, glideSec: 0.045, gain: 1.0},
		}, 0.24)
	}
}

func ResolveCueAudioPath(cue types.CueName, dataDir string) (string, error) {
	cuesDir := filepath.Join(dataDir, "cues")
	customPath := filepath.Join(cuesDir, string(cue)+".custom.wav")
	if _, err := os.Stat(customPath); err == nil {
		return customPath, nil
	}
	cachedPath := filepath.Join(cuesDir, string(cue)+".wav")
	if _, err := os.Stat(cachedPath); err == nil {
		return cachedPath, nil
	}
	if err := os.MkdirAll(cuesDir, 0o755); err != nil {
		return "", err
	}
	if err := os.WriteFile(cachedPath, GenerateCueWav(cue), 0o644); err != nil {
		return "", err
	}
	return cachedPath, nil
}
