package audio

import (
	"encoding/binary"
	"fmt"
	"math"
	"os"
	"path/filepath"
)

type WavFormat struct {
	SampleRate    int
	NumChannels   int
	BitsPerSample int
}

type ParsedWav struct {
	WavFormat
	AudioFormat int
	PCMData     []byte
}

type WavConcatItem struct {
	Path         string
	PauseAfterMs int
}

type WavConcatResult struct {
	AudioPath  string
	DurationMs int
	MimeType   string
}

// FixWavHeader patches placeholder RIFF and data chunk sizes written by streaming WAV writers.
func FixWavHeader(input []byte) []byte {
	if len(input) < 44 {
		return input
	}
	if string(input[0:4]) != "RIFF" || string(input[8:12]) != "WAVE" {
		return input
	}

	offset := 12
	dataSizeOffset := -1
	dataPayloadOffset := -1

	for offset+8 <= len(input) {
		chunkID := string(input[offset : offset+4])
		chunkSize := int(binary.LittleEndian.Uint32(input[offset+4 : offset+8]))
		if chunkID == "data" {
			dataSizeOffset = offset + 4
			dataPayloadOffset = offset + 8
			break
		}
		paddedSize := chunkSize + (chunkSize % 2)
		if paddedSize == 0 && chunkSize == 0 && offset+8 >= len(input) {
			break
		}
		nextOffset := offset + 8 + paddedSize
		if nextOffset <= offset || nextOffset > len(input) {
			break
		}
		offset = nextOffset
	}

	if dataSizeOffset < 0 || dataPayloadOffset < 0 {
		return input
	}

	expectedRiffSize := uint32(max(0, len(input)-8))
	expectedDataSize := uint32(max(0, len(input)-dataPayloadOffset))
	declaredRiffSize := binary.LittleEndian.Uint32(input[4:8])
	declaredDataSize := binary.LittleEndian.Uint32(input[dataSizeOffset : dataSizeOffset+4])

	if declaredRiffSize == expectedRiffSize && declaredDataSize <= expectedDataSize && declaredDataSize > 0 {
		return input
	}

	patched := make([]byte, len(input))
	copy(patched, input)
	binary.LittleEndian.PutUint32(patched[4:8], expectedRiffSize)
	binary.LittleEndian.PutUint32(patched[dataSizeOffset:dataSizeOffset+4], expectedDataSize)
	return patched
}

// ParseWavDurationMs computes WAV duration directly from header bytes.
func ParseWavDurationMs(buf []byte, totalFileSize int64) (int, bool) {
	if len(buf) < 12 {
		return 0, false
	}
	if string(buf[0:4]) != "RIFF" || string(buf[8:12]) != "WAVE" {
		return 0, false
	}
	if totalFileSize <= 0 {
		totalFileSize = int64(len(buf))
	}

	offset := 12
	var byteRate, sampleRate, numChannels, bitsPerSample int
	var dataBytes int64 = -1

	for offset+8 <= len(buf) {
		chunkID := string(buf[offset : offset+4])
		chunkSize := uint32(binary.LittleEndian.Uint32(buf[offset+4 : offset+8]))
		payloadStart := offset + 8

		if chunkID == "fmt " && payloadStart+16 <= len(buf) {
			numChannels = int(binary.LittleEndian.Uint16(buf[payloadStart+2 : payloadStart+4]))
			sampleRate = int(binary.LittleEndian.Uint32(buf[payloadStart+4 : payloadStart+8]))
			byteRate = int(binary.LittleEndian.Uint32(buf[payloadStart+8 : payloadStart+12]))
			bitsPerSample = int(binary.LittleEndian.Uint16(buf[payloadStart+14 : payloadStart+16]))
		} else if chunkID == "data" {
			remaining := max(int64(0), totalFileSize-int64(payloadStart))
			if chunkSize == 0 || chunkSize == 0xffffffff || int64(chunkSize) > remaining {
				dataBytes = remaining
			} else {
				dataBytes = int64(chunkSize)
			}
			break
		}

		padded := int64(chunkSize) + int64(chunkSize%2)
		nextOffset := int64(payloadStart) + padded
		if nextOffset <= int64(offset) || nextOffset > int64(len(buf)) {
			break
		}
		offset = int(nextOffset)
	}

	effectiveByteRate := byteRate
	if effectiveByteRate <= 0 {
		effectiveByteRate = sampleRate * numChannels * (bitsPerSample / 8)
	}
	if dataBytes < 0 || effectiveByteRate <= 0 {
		return 0, false
	}
	return int(math.Round(float64(dataBytes) / float64(effectiveByteRate) * 1000.0)), true
}

func GenerateSilencePCM(durationMs, sampleRate, channels, bitsPerSample int) []byte {
	if durationMs <= 0 || sampleRate <= 0 || channels <= 0 || bitsPerSample <= 0 {
		return nil
	}
	bytesPerSample := max(1, bitsPerSample/8)
	frameCount := int(math.Round((float64(durationMs) / 1000.0) * float64(sampleRate)))
	if frameCount <= 0 {
		return nil
	}
	buf := make([]byte, frameCount*channels*bytesPerSample)
	if bitsPerSample == 8 {
		for i := range buf {
			buf[i] = 0x80
		}
	}
	return buf
}

func BuildWavBuffer(pcmData []byte, format WavFormat) []byte {
	bytesPerSample := format.BitsPerSample / 8
	blockAlign := format.NumChannels * bytesPerSample
	byteRate := format.SampleRate * blockAlign
	dataSize := len(pcmData)
	riffSize := 36 + dataSize

	out := make([]byte, 44+dataSize)
	copy(out[0:4], "RIFF")
	binary.LittleEndian.PutUint32(out[4:8], uint32(riffSize))
	copy(out[8:12], "WAVE")
	copy(out[12:16], "fmt ")
	binary.LittleEndian.PutUint32(out[16:20], 16)
	binary.LittleEndian.PutUint16(out[20:22], 1)
	binary.LittleEndian.PutUint16(out[22:24], uint16(format.NumChannels))
	binary.LittleEndian.PutUint32(out[24:28], uint32(format.SampleRate))
	binary.LittleEndian.PutUint32(out[28:32], uint32(byteRate))
	binary.LittleEndian.PutUint16(out[32:34], uint16(blockAlign))
	binary.LittleEndian.PutUint16(out[34:36], uint16(format.BitsPerSample))
	copy(out[36:40], "data")
	binary.LittleEndian.PutUint32(out[40:44], uint32(dataSize))
	copy(out[44:], pcmData)
	return out
}

func ParseWavFile(buf []byte) *ParsedWav {
	if len(buf) < 12 || string(buf[0:4]) != "RIFF" || string(buf[8:12]) != "WAVE" {
		return nil
	}
	fixed := FixWavHeader(buf)
	offset := 12
	var audioFormat, numChannels, sampleRate, bitsPerSample int
	hasFmt := false
	var pcmData []byte

	for offset+8 <= len(fixed) {
		chunkID := string(fixed[offset : offset+4])
		chunkSize := binary.LittleEndian.Uint32(fixed[offset+4 : offset+8])
		payloadStart := offset + 8

		if chunkID == "fmt " && payloadStart+16 <= len(fixed) {
			audioFormat = int(binary.LittleEndian.Uint16(fixed[payloadStart : payloadStart+2]))
			numChannels = int(binary.LittleEndian.Uint16(fixed[payloadStart+2 : payloadStart+4]))
			sampleRate = int(binary.LittleEndian.Uint32(fixed[payloadStart+4 : payloadStart+8]))
			bitsPerSample = int(binary.LittleEndian.Uint16(fixed[payloadStart+14 : payloadStart+16]))
			hasFmt = true
		} else if chunkID == "data" {
			remaining := max(0, len(fixed)-payloadStart)
			effectiveSize := int(chunkSize)
			if chunkSize == 0 || chunkSize == 0xffffffff || int(chunkSize) > remaining {
				effectiveSize = remaining
			}
			pcmData = fixed[payloadStart : payloadStart+effectiveSize]
			break
		}

		padded := int64(chunkSize) + int64(chunkSize%2)
		nextOffset := int64(payloadStart) + padded
		if nextOffset <= int64(offset) || nextOffset > int64(len(fixed)) {
			break
		}
		offset = int(nextOffset)
	}

	if !hasFmt || pcmData == nil || sampleRate <= 0 || numChannels <= 0 || bitsPerSample <= 0 {
		return nil
	}
	return &ParsedWav{
		WavFormat: WavFormat{
			SampleRate:    sampleRate,
			NumChannels:   numChannels,
			BitsPerSample: bitsPerSample,
		},
		AudioFormat: audioFormat,
		PCMData:     pcmData,
	}
}

func clampInt16(v float64) int16 {
	if v > 32767 {
		return 32767
	}
	if v < -32768 {
		return -32768
	}
	return int16(math.Round(v))
}

func convertChannelsPCM16(pcm []byte, srcChannels, dstChannels int) []byte {
	if srcChannels == dstChannels {
		return pcm
	}
	srcFrameBytes := srcChannels * 2
	frameCount := len(pcm) / srcFrameBytes
	if frameCount == 0 {
		return nil
	}
	out := make([]byte, frameCount*dstChannels*2)
	if srcChannels == 1 {
		for f := 0; f < frameCount; f++ {
			sample := binary.LittleEndian.Uint16(pcm[f*2 : f*2+2])
			dstBase := f * dstChannels * 2
			for ch := 0; ch < dstChannels; ch++ {
				binary.LittleEndian.PutUint16(out[dstBase+ch*2:dstBase+ch*2+2], sample)
			}
		}
		return out
	}
	if dstChannels == 1 {
		for f := 0; f < frameCount; f++ {
			srcBase := f * srcFrameBytes
			var sum float64
			for ch := 0; ch < srcChannels; ch++ {
				sum += float64(int16(binary.LittleEndian.Uint16(pcm[srcBase+ch*2 : srcBase+ch*2+2])))
			}
			binary.LittleEndian.PutUint16(out[f*2:f*2+2], uint16(clampInt16(sum/float64(srcChannels))))
		}
		return out
	}
	copyCh := min(srcChannels, dstChannels)
	for f := 0; f < frameCount; f++ {
		srcBase := f * srcFrameBytes
		dstBase := f * dstChannels * 2
		for ch := 0; ch < copyCh; ch++ {
			sample := binary.LittleEndian.Uint16(pcm[srcBase+ch*2 : srcBase+ch*2+2])
			binary.LittleEndian.PutUint16(out[dstBase+ch*2:dstBase+ch*2+2], sample)
		}
	}
	return out
}

func resamplePCM16(pcm []byte, channels, srcRate, dstRate int) []byte {
	if srcRate == dstRate {
		return pcm
	}
	frameBytes := channels * 2
	srcFrames := len(pcm) / frameBytes
	if srcFrames == 0 {
		return nil
	}
	dstFrames := max(1, int(math.Round(float64(srcFrames)*float64(dstRate)/float64(srcRate))))
	out := make([]byte, dstFrames*frameBytes)
	ratio := float64(srcRate) / float64(dstRate)

	for i := 0; i < dstFrames; i++ {
		srcPos := float64(i) * ratio
		idx0 := min(int(math.Floor(srcPos)), srcFrames-1)
		idx1 := min(idx0+1, srcFrames-1)
		frac := srcPos - float64(idx0)

		base0 := idx0 * frameBytes
		base1 := idx1 * frameBytes
		dstBase := i * frameBytes

		for ch := 0; ch < channels; ch++ {
			off := ch * 2
			s0 := float64(int16(binary.LittleEndian.Uint16(pcm[base0+off : base0+off+2])))
			s1 := float64(int16(binary.LittleEndian.Uint16(pcm[base1+off : base1+off+2])))
			val := clampInt16(s0 + (s1-s0)*frac)
			binary.LittleEndian.PutUint16(out[dstBase+off:dstBase+off+2], uint16(val))
		}
	}
	return out
}

func ConcatWavFiles(items []WavConcatItem, outputPath string) (WavConcatResult, error) {
	if len(items) == 0 {
		return WavConcatResult{}, fmt.Errorf("ConcatWavFiles requires at least one input item")
	}

	type parsedEntry struct {
		wav          *ParsedWav
		pauseAfterMs int
	}
	entries := make([]parsedEntry, 0, len(items))
	targetRate := 0
	targetCh := 0

	for _, item := range items {
		raw, err := os.ReadFile(item.Path)
		if err != nil {
			return WavConcatResult{}, err
		}
		w := ParseWavFile(raw)
		if w == nil {
			return WavConcatResult{}, fmt.Errorf("invalid WAV file: %s", item.Path)
		}
		if w.AudioFormat != 1 || w.BitsPerSample != 16 {
			return WavConcatResult{}, fmt.Errorf("unsupported WAV encoding in %s (format=%d bits=%d)", item.Path, w.AudioFormat, w.BitsPerSample)
		}
		if w.SampleRate > targetRate {
			targetRate = w.SampleRate
		}
		if w.NumChannels > targetCh {
			targetCh = w.NumChannels
		}
		entries = append(entries, parsedEntry{wav: w, pauseAfterMs: item.PauseAfterMs})
	}

	targetFmt := WavFormat{SampleRate: targetRate, NumChannels: targetCh, BitsPerSample: 16}
	var merged []byte

	for _, e := range entries {
		pcm := e.wav.PCMData
		if e.wav.NumChannels != targetFmt.NumChannels {
			pcm = convertChannelsPCM16(pcm, e.wav.NumChannels, targetFmt.NumChannels)
		}
		if e.wav.SampleRate != targetFmt.SampleRate {
			pcm = resamplePCM16(pcm, targetFmt.NumChannels, e.wav.SampleRate, targetFmt.SampleRate)
		}
		merged = append(merged, pcm...)
		if e.pauseAfterMs > 0 {
			silence := GenerateSilencePCM(e.pauseAfterMs, targetFmt.SampleRate, targetFmt.NumChannels, 16)
			merged = append(merged, silence...)
		}
	}

	wavBuf := BuildWavBuffer(merged, targetFmt)
	if err := os.MkdirAll(filepath.Dir(outputPath), 0o755); err != nil {
		return WavConcatResult{}, err
	}
	if err := os.WriteFile(outputPath, wavBuf, 0o644); err != nil {
		return WavConcatResult{}, err
	}

	byteRate := targetFmt.SampleRate * targetFmt.NumChannels * 2
	durationMs := 0
	if byteRate > 0 {
		durationMs = int(math.Round(float64(len(merged)) / float64(byteRate) * 1000.0))
	}
	return WavConcatResult{
		AudioPath:  outputPath,
		DurationMs: durationMs,
		MimeType:   "audio/wav",
	}, nil
}
