package research

import (
	"encoding/json"
	"testing"
)

func TestCapitalTemplateCompatibility(t *testing.T) {
	old := DefaultScreen()
	old.Sort = Operand{Field: "volume_lots"}
	raw, err := json.Marshal(old)
	if err != nil {
		t.Fatal(err)
	}
	var restored ScreenDefinition
	if err = json.Unmarshal(raw, &restored); err != nil {
		t.Fatal(err)
	}
	if restored.SortCapital || len(restored.CapitalTiers) != 0 || restored.Research().Sort.Field != "volume_lots" || !restored.Descending {
		t.Fatalf("old sorting changed: %+v", restored)
	}
	restored.CapitalTiers = []string{"medium", "large"}
	restored.SortCapital = true
	restored.Descending = false
	raw, err = json.Marshal(restored)
	if err != nil {
		t.Fatal(err)
	}
	var saved ScreenDefinition
	if err = json.Unmarshal(raw, &saved); err != nil {
		t.Fatal(err)
	}
	if err = saved.Validate(); err != nil {
		t.Fatal(err)
	}
	if !saved.SortCapital || saved.Descending || len(saved.CapitalTiers) != 2 || saved.CapitalTiers[0] != "medium" || saved.CapitalTiers[1] != "large" || saved.Research().Sort.Field != "" {
		t.Fatalf("capital settings changed: %+v", saved)
	}
}
