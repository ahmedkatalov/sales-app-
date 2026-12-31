package main

import (
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"
)

type assistantWriteoff struct {
	ItemID   int     `json:"itemId"`
	Name     string  `json:"name"`
	Quantity float64 `json:"quantity"`
	Unit     string  `json:"unit"`
	Reason   string  `json:"reason"`
}

type assistantMenuPrice struct {
	ProductID int     `json:"productId"`
	Name      string  `json:"name"`
	Category  string  `json:"category"`
	Type      string  `json:"type"`
	OldPrice  float64 `json:"oldPrice"`
	Price     float64 `json:"price"`
}

// Only the separate confirmation request can change a price. Compare-and-set
// prevents a stale draft overwriting another operator's update or a retry.
func applyAssistantPrice(c *gin.Context) {
	if !requireManager(c) {
		return
	}
	a, ok := assistantPoint(c)
	if !ok {
		return
	}
	var p struct {
		ProductID int      `json:"productId"`
		OldPrice  *float64 `json:"oldPrice"`
		Price     float64  `json:"price"`
	}
	if c.ShouldBindJSON(&p) != nil || p.ProductID <= 0 || p.OldPrice == nil || !validCashAmount(*p.OldPrice) || !validCashAmount(p.Price) || p.Price <= 0 || p.Price == *p.OldPrice {
		c.JSON(400, gin.H{"error": "Проверьте товар и новую цену. Укажите сумму с точностью до копеек."})
		return
	}
	res, err := db.ExecContext(c.Request.Context(), `UPDATE menu_products SET price=? WHERE account_id=? AND id=? AND price=? AND IFNULL(hidden,0)=0`, p.Price, a.account, p.ProductID, *p.OldPrice)
	if err != nil {
		c.JSON(500, gin.H{"error": "Не удалось обновить цену."})
		return
	}
	if n, err := res.RowsAffected(); err != nil || n != 1 {
		c.JSON(http.StatusConflict, gin.H{"error": "Цена или доступность позиции изменилась. Запросите актуальную цену."})
		return
	}
	c.JSON(200, gin.H{"success": true, "price": p.Price})
}

// Prefer an exact name. Accept one inflected equivalent, but never silently
// turn "сахар" into "сахар ванильный", even if it is the only search hit.
func assistantFind[T any](items []T, name string, get func(T) string) (T, bool) {
	var found T
	key := assistantWords(name)
	if key == "" {
		return found, false
	}
	best, n := 0, 0
	for _, item := range items {
		v := get(item)
		rank := 0
		switch {
		case strings.EqualFold(strings.TrimSpace(v), strings.TrimSpace(name)):
			rank = 3
		case assistantWords(v) == key:
			rank = 2
		default:
			continue
		}
		if rank > best {
			best, n, found = rank, 1, item
		} else if rank == best {
			n++
		}
	}
	return found, n == 1
}

// A short answer like "350 мл" can resolve the size of the just-requested
// product. Always look up the candidates again in the active point.
func (d *assistantData) refine(q string, h []aiWarehouseAskMessage) (intentResponse, bool) {
	n := len(h)
	if n < 2 || h[n-1].Role != "assistant" || h[n-2].Role != "user" ||
		!strings.HasPrefix(h[n-1].Text, "Уточните позицию и размер") {
		return intentResponse{}, false
	}
	r, ok := d.shortcut(assistantText(h[n-2].Text))
	if !ok {
		return intentResponse{}, false
	}
	switch r.Intent {
	case "menu_price":
		r.MenuPrice.Name, ok = assistantVariant(d.menu, r.MenuPrice.Name, q, productName)
	case "writeoff":
		r.Writeoff.Name, ok = assistantVariant(d.stock, r.Writeoff.Name, q, stockName)
	default:
		return intentResponse{}, false
	}
	return r, ok
}

func assistantVariant[T any](items []T, previous, reply string, get func(T) string) (string, bool) {
	var found string
	query, choice := assistantWords(previous), assistantWords(reply)
	if query == "" || choice == "" {
		return "", false
	}
	for _, item := range items {
		key := " " + assistantWords(get(item)) + " "
		if strings.Contains(key, " "+query+" ") && strings.Contains(key, " "+choice+" ") {
			if found != "" {
				return "", false
			}
			found = get(item)
		}
	}
	return found, found != ""
}

func assistantClarifyItem[T any](items []T, name string, get func(T) string) intentResponse {
	var names []string
	for _, item := range assistantRank(items, name, get, 5) {
		names = append(names, get(item))
	}
	if len(names) == 0 {
		return needDetail("Не нашёл активную позицию «" + assistantClip(name, 80) + "». Уточните полное название в этой точке.")
	}
	return needDetail("Уточните позицию и размер порции или упаковки.\n• " + strings.Join(names, "\n• "))
}

const assistantAmountValue = `(\d+(?: \d{3})*(?:[.,]\d{1,2})?)\s*(к|тыс)?\s*(?:₽|р|руб|рублей|рубля|рубль)?`
const assistantAmount = assistantAmountValue + `$`
const assistantMeasure = `(\d+(?:[.,]\d+)?)\s*(кг|г|гр|л|мл|шт|штук|штуки|литр|литров|литра|грамм|граммов)`
const expenseStart = `(?:(?:запиши |добавь |внеси |занеси )?(?:расход|в расходы)[ :]+)`
const purchaseStart = `^(?:купил[аи]?|взял[аи]?|закупил[аи]?) `

const (
	expenseAskName   = "На что потратили деньги? Укажите название расхода."
	expenseAskAmount = "Сколько потратили? Укажите сумму в рублях."
)

var (
	priceCommand       = regexp.MustCompile(`^(?:измени|поменяй|обнови|поставь|установи) цену (?:на |у )?(.+?) (?:на |до |в )?` + assistantAmount)
	writeCommand       = regexp.MustCompile(`^спиши (?:со склада )?` + assistantMeasure + ` (.+)$`)
	writeAfter         = regexp.MustCompile(`^спиши (?:со склада )?(.+?) ` + assistantMeasure + `$`)
	purchaseCommand    = regexp.MustCompile(purchaseStart + assistantMeasure + ` ([\p{L} -]+?) за ` + assistantAmount)
	purchaseNameFirst  = regexp.MustCompile(purchaseStart + `([\p{L} -]+?) ` + assistantMeasure + ` за ` + assistantAmount)
	depositCommand     = regexp.MustCompile(`^(?:пополни кассу|внеси (?:наличные )?в кассу) (?:на )?` + assistantAmount)
	expenseCommand     = regexp.MustCompile(`^` + expenseStart + `(?:на |за )?([\p{L} -]+?) (?:на |за )?` + assistantAmount)
	expenseAmountFirst = regexp.MustCompile(`^(?:` + expenseStart + `|потратил[аи]? )` + assistantAmountValue + ` (?:на|за) ([\p{L} -]+)$`)
	expenseOnlyAmount  = regexp.MustCompile(`^` + expenseStart + assistantAmount)
	expenseOnlyName    = regexp.MustCompile(`^(?:запиши|добавь|занеси|внеси) (?:расход|в расходы) (?:на |за )?` + expensePurpose + `$`)
	expenseNameReply   = regexp.MustCompile(`^(?:на |за )?` + expensePurpose + `$`)
	expenseAmountReply = regexp.MustCompile(`^` + assistantAmount)
	ambiguousExpense   = regexp.MustCompile(`(?:^| )(?:не|или|но|еще|потом|также|отмени|вчера|завтра|позавчера|вместо|кроме|минус|плюс|проверь|сколько|если)(?: |$)`)
	paymentMethod      = regexp.MustCompile(`(?:^| )(с личной карты|из своих|из личных|личными|за свой счет|с карты|по карте|картой|безналом|из кассы|наличными|наличкой)(?: |$)`)
)

const expensePurpose = `(?:такси|доставк[ау]|аренд[ау]|интернет|связь|бензин|уборк[ау]|реклам[ау]|зарплат[ау]|ремонт|коммуналк[ау])`

func splitPayment(q string) (string, string) {
	if m := paymentMethod.FindStringSubmatch(q); m != nil {
		return strings.TrimSpace(strings.Replace(q, m[0], " ", 1)), m[1]
	}
	return q, ""
}

// Only continue a paired question we can reproduce from the previous
// command. Parse the combined message again, including its payment method.
func (d *assistantData) expenseTurn(q string, history []aiWarehouseAskMessage) (intentResponse, bool) {
	if d.access.can("/expenses") {
		plain, method := splitPayment(q)
		switch {
		case expenseOnlyAmount.MatchString(plain):
			return needDetail(expenseAskName), true
		case expenseOnlyName.MatchString(plain):
			return needDetail(expenseAskAmount), true
		}
		n := len(history)
		if n >= 2 && history[n-2].Role == "user" && history[n-1].Role == "assistant" {
			prev, ask := assistantText(history[n-2].Text), history[n-1].Text
			previous, _ := splitPayment(prev)
			switch {
			case ask == expenseAskName && expenseOnlyAmount.MatchString(previous) && expenseNameReply.MatchString(plain):
				name := strings.TrimPrefix(strings.TrimPrefix(plain, "на "), "за ")
				q = strings.TrimSpace(prev + " на " + name + " " + method)
			case ask == expenseAskAmount && expenseOnlyName.MatchString(previous) && expenseAmountReply.MatchString(plain):
				q = prev + " " + q
			}
		}
	}
	if assistantExpenseStart.MatchString(q) || depositCommand.MatchString(q) {
		if draft, ok := d.shortcut(q); ok && (draft.Intent == "expense" || draft.Intent == "cash_deposit") {
			return d.review(draft, q), true
		}
	}
	return intentResponse{}, false
}

func assistantNumber(s, scale string) float64 {
	v, err := strconv.ParseFloat(strings.NewReplacer(",", ".", " ", "").Replace(s), 64)
	if err != nil {
		return 0
	}
	if scale != "" {
		v = roundMoney(v * 1000)
	}
	return v
}

// These strict, single-action forms are unambiguous. Free wording, compound
// requests and corrections are handled by the selected model.
func (d *assistantData) shortcut(q string) (intentResponse, bool) {
	r := intentResponse{Source: "local"}
	if strings.Contains(q, " и ") {
		return r, false
	}
	source := ""
	q, method := splitPayment(q)
	if method != "" {
		switch method {
		case "с карты", "картой", "по карте", "безналом":
			source = "card"
		case "из кассы", "наличными", "наличкой":
			source = "cash"
		default:
			source = "owner"
		}
		if paymentMethod.MatchString(q) {
			return r, false
		}
	}
	expense := expenseCommand.FindStringSubmatch(q)
	if expense == nil {
		if m := expenseAmountFirst.FindStringSubmatch(q); m != nil {
			expense = []string{q, m[3], m[1], m[2]}
		}
	}
	purchase := purchaseCommand.FindStringSubmatch(q)
	if purchase == nil {
		if m := purchaseNameFirst.FindStringSubmatch(q); m != nil {
			purchase = []string{q, m[2], m[3], m[1], m[4], m[5]}
		}
	}
	if source != "" && expense == nil && purchase == nil {
		return r, false
	}
	if m := priceCommand.FindStringSubmatch(q); m != nil {
		r.Intent = "menu_price"
		r.MenuPrice = &assistantMenuPrice{Name: strings.Trim(m[1], `«»"`), Price: assistantNumber(m[2], m[3])}
	} else if m := depositCommand.FindStringSubmatch(q); m != nil {
		r.Intent = "cash_deposit"
		r.Cash = &aiCashDeposit{Amount: assistantNumber(m[1], m[2])}
	} else if m := expense; m != nil {
		r.Intent = "expense"
		if ambiguousExpense.MatchString(m[1]) || assistantChange.MatchString(m[1]) || containsAnyKw(m[1], "карт", "налич", "своих", "перевод", "личны", "счет", "владел", "безнал") {
			return r, false
		}
		name := m[1]
		switch name {
		case "доставку", "аренду", "уборку", "рекламу", "зарплату", "коммуналку":
			name = strings.TrimSuffix(name, "у") + "а"
		}
		r.Expense = &aiExpenseParseResult{Name: capitalizeFirst(name), Amount: assistantNumber(m[2], m[3]), PaymentSource: source}
	} else if m := purchase; m != nil {
		x, ok := assistantFind(d.stock, m[3], stockName)
		if !ok || assistantWords(x.Name) != assistantWords(m[3]) {
			return r, false
		}
		r.Intent = "purchase"
		r.PaymentSource = source
		r.Items = []aiWarehouseParseResult{{Name: x.Name, PurchaseQuantity: assistantNumber(m[1], ""), PurchaseUnit: m[2], StorageUnit: x.Unit, Price: assistantNumber(m[4], m[5])}}
	} else {
		m := writeCommand.FindStringSubmatch(q)
		if m == nil {
			m = writeAfter.FindStringSubmatch(q)
			if m == nil {
				return r, false
			}
			m[1], m[2], m[3] = m[2], m[3], m[1]
		}
		if containsAnyKw(m[3], "порч", "утиль", "истек", "просроч", "причин", "брак", "из-за", ",") {
			return r, false
		}
		r.Intent = "writeoff"
		r.Writeoff = &assistantWriteoff{Name: m[3], Quantity: assistantNumber(m[1], ""), Unit: m[2]}
	}
	return r, true
}

func assistantPayment(s string) string {
	switch s {
	case "cash", "card", "owner":
		return s
	}
	return ""
}

func (d *assistantData) review(r intentResponse, q string) intentResponse {
	a := d.access
	denied := needDetail("Для этого действия нужен доступ к соответствующему разделу точки. Обратитесь к владельцу.")
	invalid := needDetail("Не хватает данных для операции. Уточните название, количество и сумму.")
	out := intentResponse{Intent: r.Intent, Source: r.Source}
	switch r.Intent {
	case "question", "clarify":
		if strings.TrimSpace(r.Answer) == "" {
			return needDetail("Уточните, что нужно проверить или изменить.")
		}
		out.Answer = r.Answer
	case "writeoff":
		if !a.can("/warehouse") {
			return denied
		}
		w := r.Writeoff
		if w == nil || w.Quantity <= 0 || w.Unit == "" {
			return needDetail("Что списать, сколько и в каких единицах?")
		}
		x, ok := assistantFind(d.stock, w.Name, stockName)
		if !ok {
			return assistantClarifyItem(d.stock, w.Name, stockName)
		}
		unit, qty, _ := normalizeWarehouseUnit(w.Unit, w.Quantity, 0)
		if unit == "" || unit != x.Unit {
			return needDetail("Уточните количество для «" + x.Name + "». Единица учёта на складе · " + aiQuantity(1, x.Unit) + ".")
		}
		if qty > x.Quantity+stockTolerance {
			return needDetail("Недостаточно остатка. В наличии «" + x.Name + "» · " + aiQuantity(x.Quantity, x.Unit) + ". Сколько списать?")
		}
		out.Writeoff = &assistantWriteoff{ItemID: x.ID, Name: x.Name, Unit: x.Unit, Quantity: qty, Reason: strings.TrimSpace(w.Reason)}
	case "menu_price":
		if !a.manager {
			return denied
		}
		p := r.MenuPrice
		if p == nil || p.Price <= 0 || !validCashAmount(p.Price) {
			return needDetail("Уточните товар и новую цену в рублях.")
		}
		x, ok := assistantFind(d.menu, p.Name, productName)
		if !ok {
			return assistantClarifyItem(d.menu, p.Name, productName)
		}
		if x.Price == p.Price {
			return localMessage("Цена уже установлена · " + aiReportRub(p.Price) + ".")
		}
		out.MenuPrice = &assistantMenuPrice{ProductID: x.ID, Name: x.Name, Type: x.Type, Category: x.Category, OldPrice: x.Price, Price: p.Price}
	case "expense":
		if !a.can("/expenses") {
			return denied
		}
		if r.Expense == nil {
			return invalid
		}
		e := normalizeAIExpenseResult(*r.Expense, q)
		if len(e.Questions) > 0 {
			return needDetail(strings.Join(e.Questions, "\n"))
		}
		if strings.TrimSpace(r.Expense.Name) == "" || e.Amount <= 0 || !validCashAmount(e.Amount) {
			return needDetail("Какой расход записать и на какую сумму?")
		}
		e.PaymentSource = assistantPayment(e.PaymentSource)
		out.Expense = &e
	case "cash_deposit":
		if !a.manager {
			return denied
		}
		if r.Cash == nil || r.Cash.Amount <= 0 || !validCashAmount(r.Cash.Amount) {
			return needDetail("Сколько внести в кассу?")
		}
		if len(r.Cash.Questions) > 0 {
			return needDetail(strings.Join(r.Cash.Questions, "\n"))
		}
		out.Cash = r.Cash
	case "purchase":
		if !a.can("/warehouse") || !a.can("/expenses") {
			return denied
		}
		if len(r.Items) == 0 {
			return invalid
		}
		for _, x := range r.Items {
			x = reviewPurchase(x, d.stock)
			out.Items = append(out.Items, x)
		}
		out.PaymentSource = assistantPayment(r.PaymentSource)
	case "menu_create":
		if !a.manager {
			return denied
		}
		m := r.Menu
		if m == nil {
			return invalid
		}
		if len(m.Questions) > 0 {
			return needDetail(strings.Join(m.Questions, "\n"))
		}
		if strings.TrimSpace(m.Name) == "" || m.Price <= 0 || !validCashAmount(m.Price) {
			return needDetail("Уточните название и цену продажи.")
		}
		if strings.TrimSpace(m.Type) == "" || strings.TrimSpace(m.Category) == "" {
			return needDetail("В какой раздел и папку добавить товар?")
		}
		for i, ing := range m.Recipe {
			if strings.TrimSpace(ing.Name) == "" || ing.Unit == "" || normalizeImportUnit(ing.Unit) == "" || ing.Quantity <= 0 {
				return needDetail("Проверьте название, количество и единицы каждого ингредиента.")
			}
			ing.Unit = normalizeImportUnit(ing.Unit)
			ing.WarehouseItemID = 0
			if x, ok := assistantFind(d.stock, ing.Name, stockName); ok && assistantWords(x.Name) == assistantWords(ing.Name) {
				ing.Name = x.Name
				ing.WarehouseItemID = x.ID
			}
			m.Recipe[i] = ing
		}
		out.Menu = m
	case "menu_cat_create", "menu_type_create":
		if !a.manager {
			return denied
		}
		if r.Intent == "menu_type_create" {
			for _, name := range r.Names {
				if strings.TrimSpace(name) != "" {
					out.Names = append(out.Names, strings.TrimSpace(name))
				}
			}
			if len(out.Names) == 0 {
				return needDetail("Как назвать раздел?")
			}
		} else {
			if strings.TrimSpace(r.CatName) == "" || strings.TrimSpace(r.TypeName) == "" {
				return needDetail("Уточните название папки и раздел.")
			}
			out.CatName, out.TypeName = r.CatName, r.TypeName
		}
	case "cancel":
	default:
		return needDetail("Эту операцию нельзя выполнить из чата. Ничего не изменено.")
	}
	return out
}

func reviewPurchase(x aiWarehouseParseResult, stock []aiWarehouseItemRef) aiWarehouseParseResult {
	x.Name = importName(x.Name)
	x.MatchedItemID = 0
	if x.Name == "" {
		x.Questions = appendUniqueQuestion(x.Questions, "Как называется товар?")
	}
	if x.PurchaseQuantity <= 0 {
		x.Questions = appendUniqueQuestion(x.Questions, "Сколько купили?")
	}
	if x.Price <= 0 || !validCashAmount(x.Price) {
		x.Questions = appendUniqueQuestion(x.Questions, "Сколько заплатили за всю позицию?")
	}
	base, factor, _ := normalizeWarehouseUnit(x.PurchaseUnit, 1, 0)
	if x.PurchaseUnit == "" || base == "" {
		x.Questions = appendUniqueQuestion(x.Questions, "В какой единице измерения купили товар?")
	}
	x.PurchaseUnit = normalizeAIUnit(x.PurchaseUnit)
	if factor == 1000 && base == "ml" {
		x.PurchaseUnit = "l"
	} else if factor == 1000 && base == "g" {
		x.PurchaseUnit = "kg"
	} else if base != "" {
		x.PurchaseUnit = base
	}
	matched, ok := assistantFind(stock, x.Name, stockName)
	if ok && assistantWords(matched.Name) == assistantWords(x.Name) {
		x.Name, x.MatchedItemID, x.StorageUnit = matched.Name, matched.ID, matched.Unit
	} else if isGenericNewWarehouseName(x.Name) || !ok && len(assistantRank(stock, x.Name, stockName, 2)) > 1 {
		x.Questions = appendUniqueQuestion(x.Questions, fmt.Sprintf("Уточните вид или размер товара «%s».", x.Name))
	}
	if x.StorageUnit == "" {
		x.StorageUnit = base
	}
	if x.MatchedItemID == 0 {
		x.StorageUnit = normalizeAIStorageUnit(x.StorageUnit)
	}
	if base == "g" || base == "ml" {
		if x.StorageUnit != base {
			x.Questions = appendUniqueQuestion(x.Questions, "Единица закупки отличается от складской. Уточните фасовку.")
		}
		x.BasePerUnit = factor
		x.UnitsPerPackage = 1
	} else {
		if x.UnitsPerPackage <= 0 {
			x.UnitsPerPackage = 1
		}
		if isBaseWeightOrVolumeUnit(x.StorageUnit) && x.BasePerUnit <= 1 {
			if x.MatchedItemID != 0 && matched.PackagingQuantity > 1 {
				x.BasePerUnit = matched.PackagingQuantity
			} else {
				x.Questions = appendUniqueQuestion(x.Questions, "Какой вес или объём в одной упаковке?")
			}
		}
		if isPieceUnit(x.StorageUnit) && x.StorageUnit != "pcs" {
			if base != x.StorageUnit {
				x.Questions = appendUniqueQuestion(x.Questions, "Укажите количество в складских единицах · "+aiQuantity(1, x.StorageUnit)+".")
			}
			x.UnitsPerPackage, x.BasePerUnit = 1, 1
		} else if x.BasePerUnit <= 0 {
			x.BasePerUnit = 1
		}
	}
	return x
}
