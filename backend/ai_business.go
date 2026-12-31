package main

import (
	"database/sql"
	"errors"
	"fmt"
	"math"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"
)

type assistantData struct {
	access assistantAccess
	facts  map[string]any
	stock  []aiWarehouseItemRef
	menu   []assistantProduct
}

type assistantProduct struct {
	ID         int      `json:"id"`
	Name       string   `json:"name"`
	Category   string   `json:"category"`
	Type       string   `json:"type"`
	Price      float64  `json:"price"`
	Cost       float64  `json:"cost,omitempty"`
	Incomplete bool     `json:"incompleteCost,omitempty"`
	Recipe     []string `json:"recipe,omitempty"`
}

func assistantStock(id int) ([]aiWarehouseItemRef, error) {
	rows, err := db.Query(`SELECT id,name,unit,IFNULL(quantity,0),IFNULL(unit_cost,0),IFNULL(packaging_quantity,1),IFNULL(min_quantity,0)
 FROM warehouse_items WHERE account_id=? AND IFNULL(hidden,0)=0 AND IFNULL(deleted,0)=0 ORDER BY name,id`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var refs []aiWarehouseItemRef
	for rows.Next() {
		var r aiWarehouseItemRef
		if err := rows.Scan(&r.ID, &r.Name, &r.Unit, &r.Quantity, &r.UnitCost, &r.PackagingQuantity, &r.Minimum); err != nil {
			return nil, err
		}
		refs = append(refs, r)
	}
	return refs, rows.Err()
}

func assistantMenu(id int) ([]assistantProduct, error) {
	rows, err := db.Query(`SELECT p.id,p.name,COALESCE(c.name,p.category,''),COALESCE(t.name,p.type,''),IFNULL(p.price,0),IFNULL(p.cost,0)
 FROM menu_products p
 LEFT JOIN product_categories c ON c.account_id=p.account_id AND p.category_id=c.id
 LEFT JOIN product_types t ON t.account_id=p.account_id AND t.id=c.type_id
 WHERE p.account_id=? AND IFNULL(p.hidden,0)=0 ORDER BY p.name,p.id`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var list []assistantProduct
	for rows.Next() {
		var p assistantProduct
		if err := rows.Scan(&p.ID, &p.Name, &p.Category, &p.Type, &p.Price, &p.Cost); err != nil {
			return nil, err
		}
		list = append(list, p)
	}
	return list, rows.Err()
}

func aiQuantity(q float64, u string) string {
	units := map[string]string{"g": "г", "kg": "кг", "l": "л", "ml": "мл", "pcs": "шт", "bottle": "бут.", "pack": "уп.", "box": "кор."}
	if local := units[u]; local != "" {
		u = local
	}
	return strings.Replace(numberToString(q), ".", ",", 1) + " " + u
}

var assistantUnitSuffix = regexp.MustCompile(`([0-9])(мл|кг|шт|г|л|ml|kg|pcs|g|l)( |$)`)

// Rank locally before building the prompt; a long catalogue must never push a
// matching name at the end out of view. Similarities are for retrieval only.
func assistantWords(s string) string {
	terms := strings.Join(strings.FieldsFunc(strings.ToLower(assistantClip(s, 1200)), func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) }), " ")
	return normalizeWarehouseName(assistantUnitSuffix.ReplaceAllString(terms, "$1 $2$3"))
}

func assistantRank[T any](list []T, q string, name func(T) string, limit int) []T {
	type score struct{ pos, n int }
	var scores []score
	words := " " + assistantWords(q) + " "
	for i, v := range list {
		key := assistantWords(name(v))
		if key == "" {
			continue
		}
		n := 0
		if strings.Contains(words, " "+key+" ") {
			n = 100 + len(key)
		} else {
			// Число уточняет размер, но «Расход 350 ₽» само по себе
			// не повод добавлять «Латте 350 мл» в запрос к модели.
			numbers := 0
			for _, w := range strings.Fields(key) {
				if len(w) < 3 || !strings.Contains(words, " "+w+" ") {
					continue
				}
				if strings.IndexFunc(w, unicode.IsLetter) < 0 {
					numbers += len(w)
				} else {
					n += len(w)
				}
			}
			if n > 0 {
				n += numbers
			}
		}
		if n > 0 {
			scores = append(scores, score{i, n})
		}
	}
	sort.SliceStable(scores, func(i, j int) bool { return scores[i].n > scores[j].n })
	result := make([]T, 0, min(len(scores), limit))
	for _, hit := range scores[:min(len(scores), limit)] {
		result = append(result, list[hit.pos])
	}
	return result
}

func compactStock(refs []aiWarehouseItemRef, q string) []aiWarehouseItemRef {
	matches := assistantRank(refs, q, func(i aiWarehouseItemRef) string { return i.Name }, 16)
	for i := range matches {
		x := &matches[i]
		x.Name = assistantClip(x.Name, 80)
		x.Note = ""
		x.UnitCost = 0
		x.Quantity = 0
		x.Minimum = 0
		if x.PackagingQuantity <= 1 {
			x.PackagingQuantity = 0
		}
	}
	return matches
}

var stockLookup = regexp.MustCompile(`^(?:скажи |покажи )?(?:сколько (?:осталось |есть |у нас |на складе )?|остат(?:ок|ки) (?:по )?)(.+?)(?: на складе| осталось| в наличии)?$`)
var menuLookup = regexp.MustCompile(`^(?:покажи |скажи |какая |какой )?(цена|цену|сколько стоит|рецепт|состав|себестоимость|маржа) (?:у |на )?(.+?)(?: в меню)?$`)
var portionCount = regexp.MustCompile(`^(?:на )?сколько (?:порций )?(.+?) (?:можно (?:приготовить|сделать)|сможем (?:приготовить|сделать)|получится|хватит|хватит сырья|хватит продуктов)$`)
var portionFollowup = regexp.MustCompile(`^на [1-9]\d{0,4}(?: порций| порции| порцию)?$`)
var portionTarget = regexp.MustCompile(`^(?:хватит ли(?: сырья| продуктов)? на|что (?:нужно )?докупить (?:на|для)) ([1-9]\d{0,4}) (?:порций |порции |порцию )?(.+)$`)
var businessIntro = regexp.MustCompile(`^(?:(?:подскажи(?:те)?|покажи(?:те)?|скажи(?:те)?|пожалуйста),? (?:мне )?){1,3}`)
var cashTopic = regexp.MustCompile(`(?:^| )(?:касс(?:а|е|у|ой|ы|ах)?(?: |$)|налич|смен|недостач|размен|излишек|ящик)`)
var productName = func(p assistantProduct) string { return p.Name }
var stockName = func(p aiWarehouseItemRef) string { return p.Name }

func (d *assistantData) warehouse(q, search string) (string, error) {
	var err error
	d.stock, err = assistantStock(d.access.account)
	if err != nil {
		return "", err
	}
	if m := stockLookup.FindStringSubmatch(q); m != nil {
		if x, ok := assistantFind(d.stock, m[1], stockName); ok {
			return fmt.Sprintf("На складе **%s** · %s.", x.Name, aiQuantity(x.Quantity, x.Unit)), nil
		}
	}
	var low []aiWarehouseItemRef
	for _, x := range d.stock {
		if x.Quantity <= 0 || x.Minimum > 0 && x.Quantity <= x.Minimum {
			low = append(low, x)
		}
	}
	label := ""
	switch q {
	case "сколько позиций на складе", "сколько товаров на складе", "сколько наименований на складе":
		return fmt.Sprintf("Активных позиций на складе **%d**. Требуют пополнения **%d**.", len(d.stock), len(low)), nil
	case "что заканчивается", "что заканчивается на складе", "что нужно докупить", "что нужно закупить", "что докупить", "что закупить", "низкий остаток", "что пополнить", "низкие остатки", "что на исходе":
		label = "Требуют пополнения"
		if len(low) == 0 {
			return "Нет активных позиций с нулевым остатком или остатком на уровне минимума и ниже.", nil
		}
	case "что на складе в минусе", "что в минусе на складе", "отрицательные остатки", "минусы на складе":
		label = "Отрицательные остатки"
		low = slices.DeleteFunc(low, func(x aiWarehouseItemRef) bool { return x.Quantity >= 0 })
	case "что закончилось на складе", "что закончилось", "чего нет на складе":
		label = "Нулевые и отрицательные остатки"
		low = slices.DeleteFunc(low, func(x aiWarehouseItemRef) bool { return x.Quantity > 0 })
	}
	sort.SliceStable(low, func(i, j int) bool { return low[i].Quantity < low[j].Quantity })
	if label != "" {
		lines := []string{fmt.Sprintf("**%s · %d**", label, len(low))}
		for _, x := range low[:min(15, len(low))] {
			line := "• " + x.Name + " · " + aiQuantity(x.Quantity, x.Unit)
			if x.Minimum > 0 {
				line += " (минимум " + aiQuantity(x.Minimum, x.Unit) + ")"
			}
			lines = append(lines, line)
		}
		if len(low) > 15 {
			lines = append(lines, fmt.Sprintf("Ещё %d в разделе «Склад».", len(low)-15))
		}
		return strings.Join(lines, "\n"), nil
	}
	matches := assistantRank(d.stock, search, stockName, 12)
	if len(matches) == 0 && containsAnyKw(search, "остат", "докуп", "закуп", "склад", "запас", "пополн", "заканчива", "дефицит", "сырь") {
		matches = low[:min(10, len(low))]
	}
	for i := range matches {
		matches[i].Name = assistantClip(matches[i].Name, 80)
	}
	if len(matches) > 0 || containsAnyKw(search, "склад", "остат", "сырь", "запас") {
		// In catalogue prompts a missing quantity is normal. In inventory
		// answers make a zero balance explicit, including in the low list.
		type stockFact struct {
			aiWarehouseItemRef
			Quantity float64 `json:"quantity"`
		}
		sample := make([]stockFact, len(matches))
		cost := containsAnyKw(search, "цен", "стои", "дорог", "дешев", "руб", "сумм", "обойдет", "затрат", "марж", "прибыл", "бюджет", "выгод")
		for i, x := range matches {
			if !cost {
				x.UnitCost = 0
			}
			if x.PackagingQuantity <= 1 {
				x.PackagingQuantity = 0
			}
			sample[i] = stockFact{x, x.Quantity}
		}
		d.facts["stock"] = map[string]any{"active": len(d.stock), "lowCount": len(low), "sample": sample}
	}
	if containsAnyKw(search, "движени", "списан", "последние закуп", "последний приход") {
		d.facts["recentMovements"] = queryRecentMovements(d.access.account, 6)
	}
	return "", nil
}

func (d *assistantData) products(q, search string) (string, error) {
	var err error
	d.menu, err = assistantMenu(d.access.account)
	if err != nil {
		return "", err
	}
	switch q {
	case "сколько товаров в меню", "сколько позиций в меню", "сколько всего товаров в меню", "сколько всего позиций в меню":
		return fmt.Sprintf("Активных позиций в меню **%d**.", len(d.menu)), nil
	}
	if d.access.can("/warehouse") {
		if m := portionCount.FindStringSubmatch(q); m != nil {
			return d.portions(m[1], 0), nil
		}
		if m := portionTarget.FindStringSubmatch(q); m != nil {
			n, _ := strconv.Atoi(m[1])
			return d.portions(m[2], n), nil
		}
	}
	matches := assistantRank(d.menu, search, productName, 10)
	if len(matches) == 0 && d.facts["report"] == nil && containsAnyKw(search, "меню", "товар", "блюд", "марж", "напитк") {
		matches = append(matches, d.menu[:min(8, len(d.menu))]...)
	}
	if m := menuLookup.FindStringSubmatch(q); m != nil {
		if item, ok := assistantFind(d.menu, m[2], productName); ok {
			matches = []assistantProduct{item}
		} else if m[1] == "цена" || m[1] == "цену" || m[1] == "сколько стоит" {
			var variants []string
			key := assistantWords(m[2])
			for _, p := range d.menu {
				if key != "" && strings.Contains(" "+assistantWords(p.Name)+" ", " "+key+" ") {
					variants = append(variants, "• "+p.Name+" · "+aiReportRub(p.Price))
				}
			}
			if len(variants) > 0 && len(variants) <= 15 {
				return strings.Join(variants, "\n"), nil
			}
		}
	}
	for i := range matches {
		p := &matches[i]
		if containsAnyKw(search, "состав", "входит", "ингредиент", "рецепт", "себестоим", "марж", "прибыл", "расходу", "порци", "выгод") {
			recipe := loadProductRecipe(p.ID, d.access.account)
			if len(recipe) > 0 {
				p.Cost = 0
			}
			for _, r := range recipe {
				if r.Unlinked || r.UnitCost <= 0 {
					p.Incomplete = true
				}
				p.Cost += r.Cost
				p.Recipe = append(p.Recipe, r.ItemName+" "+aiQuantity(r.Quantity, r.QuantityUnit))
			}
			p.Cost = roundMoney(p.Cost)
			if p.Cost <= 0 {
				p.Incomplete = true
			}
		} else {
			p.Cost = 0
		}
	}
	if m := menuLookup.FindStringSubmatch(q); m != nil && len(matches) == 1 {
		p := matches[0]
		if _, ok := assistantFind(d.menu, m[2], productName); ok {
			switch m[1] {
			case "цена", "цену", "сколько стоит":
				return p.Name + " · **" + aiReportRub(p.Price) + "**", nil
			case "состав", "рецепт":
				if len(p.Recipe) == 0 {
					return "Для «" + p.Name + "» состав в меню пока не задан.", nil
				}
				return "**" + p.Name + "**\n• " + strings.Join(p.Recipe, "\n• "), nil
			default:
				if p.Incomplete {
					return "Для «" + p.Name + "» себестоимость неполная. Проверьте стоимость и привязку ингредиентов на складе.", nil
				}
				res := p.Name + " · себестоимость **" + aiReportRub(p.Cost) + "**, цена " + aiReportRub(p.Price) + "."
				if p.Price > 0 {
					res += fmt.Sprintf(" Маржа %.1f%%.", 100*(p.Price-p.Cost)/p.Price)
				}
				return res, nil
			}
		}
	}
	// Never send the full recipe book to answer a catalogue-wide question.
	for i := range matches {
		p := &matches[i]
		p.Name, p.Category, p.Type = assistantClip(p.Name, 80), assistantClip(p.Category, 50), assistantClip(p.Type, 50)
		if i >= 3 {
			p.Recipe = nil
		} else if len(p.Recipe) > 12 {
			p.Recipe = p.Recipe[:12]
			p.Incomplete = true
		}
		for j := range p.Recipe {
			p.Recipe[j] = assistantClip(p.Recipe[j], 80)
		}
	}
	if len(matches) > 0 || containsAnyKw(q, "меню", "товар", "блюд", "напитк") {
		d.facts["menu"] = map[string]any{"active": len(d.menu), "sample": matches}
	}
	if assistantChange.MatchString(search) && containsAnyKw(search, "меню", "раздел", "папк", "категор", "блюд", "товар") {
		d.facts["types"] = queryProductTypes(d.access.account)
		d.facts["folders"] = queryProductCategories(d.access.account)
	}
	return "", nil
}

// Use the stored recipe quantities that the till consumes, including yield
// adjustments. A repeated ingredient may appear in several parts of a recipe.
func (d *assistantData) portions(name string, target int) string {
	product, ok := assistantFind(d.menu, name, productName)
	if !ok {
		return assistantClarifyItem(d.menu, name, productName).Answer
	}
	recipe := loadProductRecipe(product.ID, d.access.account)
	if len(recipe) == 0 {
		return "Для «" + product.Name + "» сначала добавьте состав в меню."
	}
	perServing := map[int]float64{}
	for _, row := range recipe {
		if row.Unlinked || row.StorageQuantity <= 0 {
			return "Не хватает данных для расчёта. Проверьте количества и привязку ингредиентов «" + product.Name + "» к складу."
		}
		perServing[row.WarehouseItemID] += row.StorageQuantity
	}
	capacity := math.Inf(1)
	var limiting string
	var missing []string
	for _, x := range d.stock {
		unit, exists := perServing[x.ID]
		if !exists {
			continue
		}
		delete(perServing, x.ID)
		n := math.Max(0, math.Floor((x.Quantity+stockTolerance)/unit))
		if n < capacity {
			capacity, limiting = n, x.Name
		}
		if need := float64(target)*unit - x.Quantity; target > 0 && need > stockTolerance {
			missing = append(missing, "• "+x.Name+" · "+aiQuantity(math.Ceil(need*1000)/1000, x.Unit))
		}
	}
	if len(perServing) != 0 || limiting == "" {
		return "В составе «" + product.Name + "» есть недоступное сырьё. Проверьте привязки на складе."
	}
	s := fmt.Sprintf("**%s** · по остаткам хватит на %.0f порц. В первую очередь закончится «%s».", product.Name, capacity, limiting)
	if len(missing) > 0 {
		s += fmt.Sprintf("\nНа %d порц. нужно докупить с учётом текущих остатков\n", target) + strings.Join(missing, "\n")
	}
	return s
}

func (d *assistantData) balances(q, search string) (string, error) {
	rows, err := db.Query(`WITH balances AS (SELECT dc.name,`+debtBalanceSQL+` AS due FROM debt_customers dc WHERE dc.account_id=?)
 SELECT name,due FROM balances WHERE due>0 ORDER BY due DESC,name`, d.access.account)
	if err != nil {
		return "", err
	}
	defer rows.Close()
	var total int64
	var count int
	var names, mentioned []string
	for rows.Next() {
		var name string
		var amount float64
		if err := rows.Scan(&name, &amount); err != nil {
			return "", err
		}
		total += moneyCents(amount)
		count++
		if count <= 10 {
			names = append(names, assistantClip(name, 64)+" · "+aiReportRub(amount))
		}
		if len(mentioned) < 10 && name != "" && strings.Contains(" "+search+" ", " "+assistantText(name)+" ") {
			mentioned = append(mentioned, assistantClip(name, 64)+" · "+aiReportRub(amount))
		}
	}
	if err := rows.Err(); err != nil {
		return "", err
	}
	sum := float64(total) / 100
	switch q {
	case "долги", "должники", "должников", "кто должен", "кто нам должен", "кто должен деньги", "кто и сколько нам должен", "кто нам должен и сколько", "сколько нам должны", "сколько долгов", "сколько должников", "общий долг":
		if count == 0 {
			return "Открытых долгов нет.", nil
		}
		answer := fmt.Sprintf("Клиентов с долгом · %d. К получению **%s**.", count, aiReportRub(sum))
		answer += "\n• " + strings.Join(names, "\n• ")
		if len(names) < count {
			answer += fmt.Sprintf("\nЕщё %d в разделе «Долги».", count-len(names))
		}
		return answer, nil
	}
	// Для анализа общих сумм не нужны имена должников.
	debts := map[string]any{"customers": count, "dueAfterPayments": sum}
	if len(mentioned) > 0 {
		debts["sample"] = mentioned
	} else if containsAnyKw(search, "кто", "кому", "клиент", "список", "должник", "топ", "крупн") {
		debts["sample"] = names
	}
	d.facts["debts"] = debts
	return "", nil
}

func (d *assistantData) shift(q string) (string, error) {
	// Вопрос помощнику не должен закрывать просроченную смену или запускать
	// другие изменения в кассе. Читаем обе смены на один момент времени.
	tx, err := db.Begin()
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	day, err := readCashDay(tx, d.access.account, time.Now())
	if err != nil {
		return "", err
	}
	var s *cashShiftView
	if day.shiftID != 0 {
		s, err = readOpenShift(tx, d.access.account, day.now.Format(time.RFC3339))
		if err != nil {
			return "", err
		}
	}
	switch q {
	case "сколько наличных", "сколько наличных в кассе", "сколько в кассе наличных", "сколько в кассе", "сколько сейчас в кассе", "сколько денег в кассе", "сколько сейчас денег в кассе", "остаток в кассе", "остаток наличных в кассе", "открыта ли смена", "смена открыта", "сколько должно быть в кассе", "текущая смена", "состояние кассы", "итоги текущей смены по кассе":
		if s == nil {
			return "Сейчас нет открытой смены.", nil
		}
		return fmt.Sprintf("В кассе по учёту **%s**.\nРазмен %s · Наличные продажи %s · Погашения долгов %s\nВнесено %s · Изъято %s · Расходы %s · Расчёты с владельцем %s", aiReportRub(s.Expected), aiReportRub(s.OpeningCash), aiReportRub(s.CashSales), aiReportRub(s.DebtCash), aiReportRub(s.CashIn), aiReportRub(s.CashOut), aiReportRub(s.CashExpenses), aiReportRub(s.OwnerCash)), nil
	}
	d.facts["openShift"] = nil
	if s != nil {
		d.facts["openShift"] = map[string]any{
			"openedAt": s.OpenedAt, "expectedCash": s.Expected, "openingCash": s.OpeningCash,
			"cashSales": s.CashSales, "cashIn": s.CashIn, "cashOut": s.CashOut,
			"cashExpenses": s.CashExpenses, "ownerCash": s.OwnerCash, "debtCash": s.DebtCash,
		}
	}
	if !containsAnyKw(q, "последн", "закрыт", "сверк", "расхожд", "недостач", "излишек") {
		return "", nil
	}
	var direct bool
	switch q {
	case "последняя закрытая смена", "последнюю закрытую смену", "сверка последней закрытой смены", "расхождение последней закрытой смены", "как закрыли последнюю смену":
		direct = true
	}
	var closed string
	var expected float64
	var actual, difference *float64
	err = tx.QueryRow(`SELECT IFNULL(strftime('%d.%m.%Y %H:%M',closed_at,'localtime'),''),expected_cash,counted_cash,difference
		FROM cash_shifts WHERE account_id=? AND status='closed' ORDER BY id DESC LIMIT 1`, d.access.account).Scan(&closed, &expected, &actual, &difference)
	if errors.Is(err, sql.ErrNoRows) {
		if direct {
			return "В журнале ещё нет закрытых смен.", nil
		}
		d.facts["lastClosedShift"] = nil
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if direct {
		answer := "Последняя закрытая смена · " + closed + "\nПо учёту **" + aiReportRub(expected) + "**."
		if actual == nil || difference == nil {
			return answer + " Фактический остаток не указан, расхождение неизвестно.", nil
		}
		answer += " По пересчёту **" + aiReportRub(*actual) + "**."
		switch {
		case *difference < 0:
			return answer + " Недостача " + aiReportRub(-*difference) + ".", nil
		case *difference > 0:
			return answer + " Излишек " + aiReportRub(*difference) + ".", nil
		default:
			return answer + " Расхождений нет.", nil
		}
	}
	d.facts["lastClosedShift"] = map[string]any{"closed": closed, "expected": expected, "actual": actual, "difference": difference, "autoClosed": actual == nil}
	return "", nil
}

func (d *assistantData) prepare(q string, h []aiWarehouseAskMessage) (string, error) {
	a := d.access
	q = businessIntro.ReplaceAllString(q, "")
	if a.manager {
		report, unambiguous := reportWithHistory(q, h)
		facts, direct, err := aiReport(a.account, report, time.Now())
		if err != nil || unambiguous && direct != "" {
			return direct, err
		}
		if facts != nil {
			d.facts["report"] = facts
		}
	}
	search := q
	// A short follow-up can refer to an object in the previous user turn.
	if strings.HasPrefix(q, "а ") || containsAnyKw(q, "его ", "этого", "нее ", "нее?", "там ", "тогда ") || len([]rune(q)) < 12 {
		for i := len(h) - 1; i >= 0; i-- {
			if h[i].Role == "user" {
				search += " " + assistantText(h[i].Text)
				break
			}
		}
	}
	if a.can("/pos") && cashTopic.MatchString(search) {
		if answer, err := d.shift(q); err != nil || answer != "" {
			return answer, err
		}
	}
	if a.can("/debts") && containsAnyKw(search, "долг", "долж", "задолж", "погаш", "кредит") {
		if answer, err := d.balances(q, search); err != nil || answer != "" {
			return answer, err
		}
	}
	if a.can("/pending-payments") && containsAnyKw(search, "отложен", "к оплате", "ожидан", "неоплачен", "ждет оплат", "ждут оплат") {
		var n int
		var sum float64
		if err := db.QueryRow(`SELECT COUNT(*),IFNULL(SUM(ROUND(total*100)),0)/100.0 FROM pending_sales WHERE account_id=?`, a.account).Scan(&n, &sum); err != nil {
			return "", err
		}
		switch q {
		case "сколько отложенных заказов", "сколько заказов в ожидании", "сколько к оплате", "отложенные заказы", "что к оплате", "заказы в ожидании", "сколько заказов к оплате", "сколько неоплаченных заказов", "сколько отложенных чеков":
			return fmt.Sprintf("Отложенных заказов · **%d**. К оплате **%s**.", n, aiReportRub(sum)), nil
		}
		d.facts["pending"] = map[string]any{"count": n, "total": sum}
	}
	if a.can("/pos") && containsAnyKw(search, "заказ", "сайт") {
		var n, accepted int
		if err := db.QueryRow(`SELECT COUNT(CASE WHEN status='new' THEN 1 END),COUNT(CASE WHEN status='accepted' THEN 1 END) FROM online_orders WHERE account_id=? AND status IN ('new','accepted')`, a.account).Scan(&n, &accepted); err != nil {
			return "", err
		}
		if q == "заказы с сайта" || q == "сколько заказов с сайта" {
			return fmt.Sprintf("Заказы с сайта · новых %d, принятых %d.", n, accepted), nil
		}
		d.facts["onlineOrders"] = map[string]int{"new": n, "accepted": accepted}
	}
	if a.can("/expenses") && containsAnyKw(search, "последние расходы", "последние траты", "последний расход") {
		d.facts["recentExpenses"] = queryGlobalExpenses(a.account, 6)
	}
	if a.can("/sales-analytics") && containsAnyKw(search, "последние продажи", "последние чеки", "последний чек") {
		d.facts["recentSales"] = queryRecentSales(a.account, 6)
	}
	if a.manager && containsAnyKw(search, "сотрудник", "продав", "работник", "кассир", "персонал") {
		d.facts["employees"] = queryEmployees(a.account)
	}
	if a.isOwner && containsAnyKw(search, "точк", "филиал") {
		d.facts["workspaces"] = queryWorkspaces(a.owner)
	}
	portionQuery := portionCount.MatchString(q) || portionTarget.MatchString(q)
	if a.can("/warehouse") && (portionQuery || stockLookup.MatchString(q) || containsAnyKw(search, "склад", "закуп", "заканчива", "закончилось", "докуп", "запас", "остат", "остал", "сырь", "грамм", "спиш", "списа", "приход", "движен", "пополн", "состав", "купил", "взял", "расходу", "порци", "на исходе", "хватит") || !assistantQuestion.MatchString(q)) {
		if answer, err := d.warehouse(q, search); err != nil || answer != "" {
			return answer, err
		}
	}
	if a.can("/work") && (portionQuery || containsAnyKw(search, "цен", "стоит", "товар", "меню", "рецепт", "марж", "напит", "кофе", "ингредиент", "продукт", "порци", "состав", "блюд", "папк", "категор", "себестоим", "раздел", "входит", "выгод", "прода") || !assistantQuestion.MatchString(q)) {
		if answer, err := d.products(q, search); err != nil || answer != "" {
			return answer, err
		}
	}
	return "", nil
}
