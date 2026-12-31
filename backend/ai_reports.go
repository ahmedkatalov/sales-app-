package main

import (
	"database/sql"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const reportMetric = `(?:выручк[ау]|продажи|оборот|(?:валовая |чистая )?прибыль|расходы|траты|средний чек|количество чеков|чеки)`

// A local answer is only appropriate for a complete, unambiguous read request.
// More specific questions (e.g. a seller, a product, or an explanation) get
// dated facts for the assistant, never a generic total presented as the answer.
var (
	reportTopic    = regexp.MustCompile(`(^| )(выручк|выручил|наторговал|продаж|продал|продан|пробил|оборот|чек(?:и|а|ов)?(?: |$)|расход|потрат|затрат|трат(?:а|ы| |$)|прибыл|заработал|финансов|финотчет|отчет|сводк|итог|топ(?: |-|$)|самые популярные|что (?:продается|лучше всего прода))`)
	reportAction   = regexp.MustCompile(`(^| )(запиш|запис|созда|добав|оформ|удал|исправь|измени(?: |ть|$)|поменяй|внеси|спиш|оплати(?: |л|ть|$)|проведи|пополни|скрой|обнови|купил|отмени|пробей|напечат|распечат|выдай|отправ)`)
	reportDraft    = regexp.MustCompile(`^(?:потратил[а]? |(?:расход|трата) \d)`)
	reportIntro    = regexp.MustCompile(`^(?:а )?(?:пожалуйста )?(?:(?:покажи|скажи|расскажи|дай|выведи|посчитай|подскажи)(?:те)? (?:мне )?)?(?:какая |какой |какие |каковы |какова |как идут |как шли )?(?:у нас |наша |наши )?`)
	reportSales    = regexp.MustCompile(`^(?:продажи|выручка|выручку|оборот|средний чек|чеки|количество (?:чеков|продаж)|сумма продаж|сколько (?:было |мы |у нас |пробили )?(?:продаж|чеков|продали|выручки|выручили|наторговали)(?: было| пробили)?|статистика продаж|статистику продаж|отчет по продажам)$`)
	reportProfit   = regexp.MustCompile(`^(?:прибыль|валовая прибыль|чистая прибыль|чистую прибыль|валовую прибыль|сколько (?:заработали|прибыли)|сводка|сводку|итоги|итоги дня|итог дня|отчет|финансовый отчет|финотчет)$`)
	reportExpenses = regexp.MustCompile(`^(?:расходы|затраты|траты|сумма расходов|сколько (?:было |мы )?(?:расходов|потратили)|на что потратили|отчет по расходам)$`)
	reportPayments = regexp.MustCompile(`^(?:выручка|выручку|оборот|продажи|сумма продаж|сколько (?:мы )?(?:продали|выручили|наторговали)) (?:наличными|наличкой|за наличные|переводом|переводами|по переводам|в долг|по (?:видам|способам|типам) оплаты|по оплатам|наличными и переводом)$`)
	reportCashiers = regexp.MustCompile(`^(?:(?:продажи|выручка|выручку|чеки|количество чеков|отчет|отчет по продажам) по (?:кассирам|продавцам|сотрудникам|работникам)|кто сколько (?:продал|пробил|выручил)|сколько (?:чеков )?(?:продал|пробил|выручил) каждый (?:кассир|продавец|сотрудник))$`)
	reportSummary  = regexp.MustCompile(`^` + reportMetric + `(?: (?:и )?` + reportMetric + `){1,4}$`)
	reportRanking  = regexp.MustCompile(`^(?:топ(?:[ -]([1-9]|10))?(?: продаж| товаров| позиций| продуктов)?(?: по (?:выручке|количеству|продажам))?|самые популярные (?:товары|позиции)|что (?:продается лучше всего|лучше всего продается|продали больше всего))$`)
	reportProduct  = regexp.MustCompile(`^сколько (?:порций |штук )?(?:(?:мы )?продали (.+)|(.+) (?:мы )?продали)$`)
	reportDate     = regexp.MustCompile(`(?:^| )(?:(?:за|с) )?(\d{4}-\d{2}-\d{2}|\d{1,2}\.\d{1,2}\.\d{4})(?: (?:по|до|-) (\d{4}-\d{2}-\d{2}|\d{1,2}\.\d{1,2}\.\d{4}))?(?: |$)`)
	reportRelative = regexp.MustCompile(`(?:^| )(?:(?:за|на|в) )?(сегодня|(?:сегодняшний |текущий )?день|вчерашний день|вчера|позавчера|(?:последние |последних |последний )?\d{1,3} (?:день|дня|дней)|(?:эту |этой |текущую |текущей |прошлую |прошлой |предыдущую |предыдущей |последнюю )?недел(?:ю|ей|е|и)|(?:этот |текущий |прошлый |предыдущий |этом |прошлом |прошлым |предыдущим )?(?:месяц(?:е|ем)?|год(?:у|ом)?)|с начала (?:месяца|недели|года)|все время)(?: |$)`)
	// Expand an omitted period noun, e.g. «эту и прошлую неделю».
	reportCompare = strings.NewReplacer(
		"эту и прошлую неделю", "эту неделю и прошлую неделю",
		"этот и прошлый месяц", "этот месяц и прошлый месяц",
		"сегодня со вчерашним днем", "сегодня и вчера",
	)
	reportCompareEnd = regexp.MustCompile(`(неделю|месяц) (?:с|и) (прошлую|прошлой|прошлый|прошлым|предыдущей|предыдущим|эту|этот)$`)
)

type aiReportPeriod struct{ from, to string }

func (p aiReportPeriod) label() string {
	if p.from == "" {
		return "За всё время"
	}
	dmy := func(s string) string { return s[8:] + "." + s[5:7] + "." + s[:4] }
	if p.from == p.to {
		return dmy(p.from)
	}
	return dmy(p.from) + " – " + dmy(p.to)
}

func reportPeriod(q string, today time.Time) (aiReportPeriod, string, bool) {
	from, to := today, today
	if m := reportDate.FindStringSubmatch(q); m != nil {
		date := func(s string) (time.Time, error) {
			if strings.Contains(s, ".") {
				return time.Parse("2.1.2006", s)
			}
			return time.Parse(time.DateOnly, s)
		}
		var err error
		if from, err = date(m[1]); err != nil {
			return aiReportPeriod{}, "", false
		}
		to = from
		if strings.HasPrefix(strings.TrimSpace(m[0]), "с ") {
			to = today
		}
		if m[2] != "" {
			if to, err = date(m[2]); err != nil {
				return aiReportPeriod{}, "", false
			}
		}
		if to.Before(from) {
			return aiReportPeriod{}, "", false
		}
		q = strings.Replace(q, m[0], " ", 1)
	} else if m := reportRelative.FindStringSubmatch(q); m != nil {
		q = strings.Replace(q, m[0], " ", 1)
		period := m[1]
		prev := containsAnyKw(period, "прошл", "предыдущ")
		switch {
		case period == "все время":
			return aiReportPeriod{}, strings.TrimSpace(q), true
		case period == "сегодня" || period == "день" || period == "сегодняшний день" || period == "текущий день":
			// Both dates already refer to the current business day.
		case period == "вчера" || period == "вчерашний день":
			from = today.AddDate(0, 0, -1)
			to = from
		case period == "позавчера":
			from = today.AddDate(0, 0, -2)
			to = from
		case period == "неделю" || period == "последнюю неделю":
			from = today.AddDate(0, 0, -6)
		case strings.Contains(period, "недел"):
			from = today.AddDate(0, 0, -(int(today.Weekday())+6)%7)
			if prev {
				from, to = from.AddDate(0, 0, -7), from.AddDate(0, 0, -1)
			}
		case strings.Contains(period, "месяц"):
			from = today.AddDate(0, 0, 1-today.Day())
			if prev {
				from, to = from.AddDate(0, -1, 0), from.AddDate(0, 0, -1)
			}
		case strings.Contains(period, "год"):
			from = today.AddDate(0, 0, 1-today.YearDay())
			if prev {
				from, to = from.AddDate(-1, 0, 0), from.AddDate(0, 0, -1)
			}
		default:
			words := strings.Fields(period)
			days, _ := strconv.Atoi(words[len(words)-2])
			if days < 1 || days > 366 {
				return aiReportPeriod{}, "", false
			}
			from = today.AddDate(0, 0, 1-days)
		}
	}
	return aiReportPeriod{from.Format(time.DateOnly), to.Format(time.DateOnly)}, strings.TrimSpace(q), true
}

// Read one receipt at a time to apply exactly the same per-item discount
// distribution as /sales/stats. Extras affect discounts, not the product ranking.
func aiReportProducts(tx *sql.Tx, account int, off string, p aiReportPeriod, byRevenue bool, limit int, term string) ([]productSales, error) {
	rows, err := tx.Query(`SELECT s.id, s.total, IFNULL(si.name,''), si.qty,
		COALESCE(si.total,si.qty*si.price,0), IFNULL(si.is_extra,0)
		FROM active_sales s JOIN sale_items si ON si.sale_id=s.id
		WHERE s.account_id=? AND (?='' OR date(s.created_at,'localtime'`+off+`) BETWEEN ? AND ?)
		ORDER BY s.id, si.id`, account, p.from, p.from, p.to)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	products := map[string]*productSales{}
	var sale Sale
	flush := func() {
		allocateSaleRevenue(&sale)
		for _, item := range sale.Items {
			if item.IsExtra {
				continue
			}
			if products[item.Name] == nil {
				products[item.Name] = &productSales{Name: item.Name}
			}
			products[item.Name].Qty += item.Qty
			products[item.Name].Revenue += item.NetTotal
		}
		sale.Items = sale.Items[:0]
	}
	for rows.Next() {
		var item SaleItem
		var id int
		var total float64
		if err := rows.Scan(&id, &total, &item.Name, &item.Qty, &item.Total, &item.IsExtra); err != nil {
			return nil, err
		}
		if id != sale.ID {
			flush()
			sale.ID, sale.Total = id, total
		}
		sale.Items = append(sale.Items, item)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	flush()
	if term != "" {
		// If multiple sizes or flavors match, keep them separate. A match
		// for «латте» should not silently add an «айс латте» to its total.
		for name := range products {
			words := strings.ReplaceAll(strings.ToLower(name), "ё", "е")
			if !strings.Contains(" "+words+" ", " "+term+" ") {
				delete(products, name)
			}
		}
	}
	result := topSales(products, limit, byRevenue)
	for i := range result {
		result[i].Name = assistantClip(result[i].Name, 100)
	}
	return result, nil
}

func aiReportRub(n float64) string {
	s := strings.TrimSuffix(strconv.FormatFloat(roundMoney(n), 'f', 2, 64), ".00")
	return strings.Replace(s, ".", ",", 1) + " ₽"
}

// «А прибыль?» после «Выручка за неделю» наследует только период.
// Не подставляем сегодняшний итог за выбранного продавца или товар.
func reportWithHistory(q string, h []aiWarehouseAskMessage) (string, bool) {
	if !strings.HasPrefix(q, "а ") || reportRelative.MatchString(q) || reportDate.MatchString(q) {
		return q, true
	}
	general := func(s string) bool {
		return reportSales.MatchString(s) || reportProfit.MatchString(s) || reportExpenses.MatchString(s) || reportSummary.MatchString(s)
	}
	next := reportIntro.ReplaceAllString(q, "")
	shortSale := reportPayments.MatchString("выручка "+next) || reportCashiers.MatchString("выручка "+next)
	if !shortSale && !general(next) && !reportCashiers.MatchString(next) && !reportPayments.MatchString(next) {
		return q, true
	}
	for i := len(h) - 2; i >= 0 && h[i].Role == "user" && h[i+1].Role == "assistant"; i -= 2 {
		prev := assistantTopic(assistantText(h[i].Text), h[:i])
		if !reportTopic.MatchString(prev) || reportAction.MatchString(prev) || reportDraft.MatchString(prev) {
			break
		}
		period := reportDate.FindString(prev)
		if period == "" {
			period = reportRelative.FindString(prev)
		}
		old := prev
		if period != "" {
			old = strings.Replace(prev, period, " ", 1)
		}
		old = reportIntro.ReplaceAllString(strings.Join(strings.Fields(old), " "), "")
		if !general(old) || shortSale && !reportSales.MatchString(old) {
			return prev, false
		}
		if shortSale {
			q = "выручка " + next
		}
		if period != "" {
			return q + " " + strings.TrimSpace(period), true
		}
		if !strings.HasPrefix(prev, "а ") {
			break
		}
	}
	return q, true
}

func aiReport(accID int, question string, now time.Time) (facts map[string]any, directAnswer string, err error) {
	q := strings.ToLower(strings.Trim(question, " \n\t.,!?"))
	q = strings.Join(strings.Fields(strings.NewReplacer("ё", "е", ",", " ", "?", " ").Replace(q)), " ")
	if accID <= 0 || q == "топ" || !reportTopic.MatchString(q) || reportAction.MatchString(q) || reportDraft.MatchString(q) {
		return nil, "", nil
	}

	// Use SQLite's localtime and the point's configured start of day, just
	// like the sales, expenses and finance pages (including after midnight).
	tx, err := db.Begin()
	if err != nil {
		return nil, "", err
	}
	defer tx.Rollback()
	off, err := dayOffset(tx, accID)
	if err != nil {
		return nil, "", err
	}
	var day string
	if err := tx.QueryRow(`SELECT date(?, 'localtime'`+off+`)`, now.Format(time.RFC3339)).Scan(&day); err != nil {
		return nil, "", err
	}
	today, err := time.Parse(time.DateOnly, day)
	if err != nil {
		return nil, "", err
	}
	q = reportCompareEnd.ReplaceAllString(reportCompare.Replace(q), "$1 и $2 $1")
	p, subject, ok := reportPeriod(q, today)
	if !ok {
		return nil, "Уточните даты отчёта, например с 01.03.2026 по 15.03.2026.", nil
	}
	if !reportRelative.MatchString(subject) && !reportDate.MatchString(subject) {
		return aiReadReport(tx, accID, off, p, reportIntro.ReplaceAllString(subject, ""))
	}

	// Calculate both periods in the same read transaction, never compare a
	// fresh total with a stale figure from the conversation.
	other, subject, ok := reportPeriod(subject, today)
	if !ok {
		return nil, "Уточните даты второго периода.", nil
	}
	subject = strings.TrimPrefix(subject, "сравни ")
	for _, conjunction := range []string{"и", "с", "со", "против"} {
		subject = strings.TrimSuffix(strings.TrimPrefix(subject, conjunction+" "), " "+conjunction)
	}
	subject = reportIntro.ReplaceAllString(subject, "")
	first, firstAnswer, err := aiReadReport(tx, accID, off, p, subject)
	if err != nil {
		return nil, "", err
	}
	second, secondAnswer, err := aiReadReport(tx, accID, off, other, subject)
	if err != nil {
		return nil, "", err
	}
	first["comparison"] = second
	// «Выручка вчера и расходы сегодня» — разные метрики для разных дат.
	if firstAnswer != "" && secondAnswer != "" && !reportSummary.MatchString(subject) {
		directAnswer = firstAnswer + "\n\n" + secondAnswer
		// For a single metric, show the signed difference with explicit
		// dates. In particular, a zero base needs no percentage estimate.
		metric, label := "", ""
		switch subject {
		case "выручка", "выручку", "оборот":
			metric, label = "revenue", "Выручка"
		case "средний чек":
			metric, label = "averageCheck", "Средний чек"
		case "чистая прибыль", "чистую прибыль":
			metric, label = "netProfit", "Чистая прибыль"
		case "валовая прибыль", "валовую прибыль":
			metric, label = "grossProfit", "Валовая прибыль"
		}
		if metric != "" {
			a, b := first[metric].(float64), second[metric].(float64)
			directAnswer = fmt.Sprintf("**%s**\n%s · %s\n%s · %s\nПервый период минус второй · %s",
				label, p.label(), aiReportRub(a), other.label(), aiReportRub(b), aiReportRub(a-b))
		}
	}
	return first, directAnswer, nil
}

func aiReadReport(tx *sql.Tx, accID int, off string, p aiReportPeriod, subject string) (facts map[string]any, directAnswer string, err error) {
	if reportCashiers.MatchString(subject) {
		return aiCashierReport(tx, accID, off, p)
	}
	top := reportRanking.FindStringSubmatch(subject)
	term := ""
	if m := reportProduct.FindStringSubmatch(subject); m != nil {
		term = strings.Trim(m[1]+m[2], "«»\" ")
	}
	flow, err := readMoneyFlow(tx, accID, off, p.from, p.to, false)
	if err != nil {
		return nil, "", err
	}
	var count int
	var qty, cost float64
	err = tx.QueryRow(`SELECT COUNT(DISTINCT s.id), COALESCE(SUM(si.qty),0), COALESCE(SUM(si.qty*si.cost),0)
		FROM active_sales s LEFT JOIN sale_items si ON si.sale_id=s.id
		WHERE s.account_id=? AND (?='' OR date(s.created_at,'localtime'`+off+`) BETWEEN ? AND ?)`,
		accID, p.from, p.from, p.to).Scan(&count, &qty, &cost)
	if err != nil {
		return nil, "", err
	}
	cost = roundMoney(cost)
	revenue := roundMoney(flow.salesCash + flow.salesCard + flow.salesDebt)
	expenses := roundMoney(flow.expenseCash + flow.expenseCard + flow.expenseOwner)
	purchases := roundMoney(flow.purchaseCash + flow.purchaseCard + flow.purchaseOwner)
	gross := roundMoney(revenue - cost)
	net := roundMoney(gross - expenses)
	avg := 0.0
	if count > 0 {
		avg = float64((moneyCents(revenue)+int64(count)/2)/int64(count)) / 100
	}
	facts = map[string]any{
		"from": p.from, "to": p.to, "salesCount": count, "itemsSold": qty,
		"revenue": revenue, "cash": flow.salesCash, "transfer": flow.salesCard, "debt": flow.salesDebt,
		"averageCheck": avg, "cost": cost, "grossProfit": gross, "netProfit": net,
		"expenses": expenses, "purchases": purchases, "totalSpent": roundMoney(expenses + purchases),
	}

	title := "**" + p.label() + "**\n"
	rub := aiReportRub
	switch {
	case reportPayments.MatchString(subject):
		directAnswer = fmt.Sprintf("%sНаличные **%s** · Переводы **%s** · В долг **%s**.\nОбщая выручка %s.",
			title, rub(flow.salesCash), rub(flow.salesCard), rub(flow.salesDebt), rub(revenue))
	case reportSummary.MatchString(subject):
		directAnswer = fmt.Sprintf("%sВыручка **%s**. Чеков %d, средний чек %s.\nСебестоимость %s · Валовая прибыль %s.\nРасходы %s · Закупки на склад %s.\nЧистая прибыль **%s**.",
			title, rub(revenue), count, rub(avg), rub(cost), rub(gross), rub(expenses), rub(purchases), rub(net))
	case reportSales.MatchString(subject):
		directAnswer = fmt.Sprintf("%sВыручка **%s**. Чеков %d, средний чек %s. Продано единиц · %s.\nНаличные %s · Переводы %s · В долг %s.",
			title, rub(revenue), count, rub(avg), numberToString(qty), rub(flow.salesCash), rub(flow.salesCard), rub(flow.salesDebt))
	case reportProfit.MatchString(subject):
		directAnswer = fmt.Sprintf("%sЧистая прибыль **%s**.\nВыручка %s · Себестоимость %s · Валовая прибыль %s.\nРасходы %s. Закупки на склад %s. Сырьё уменьшает прибыль по мере продажи товара.",
			title, rub(net), rub(revenue), rub(cost), rub(gross), rub(expenses), rub(purchases))
	case top != nil || containsAnyKw(subject, "топ", "популярн", "продал", "лучше прода", "какие товары"):
		limit := 5
		if top != nil && top[1] != "" {
			limit, _ = strconv.Atoi(top[1])
		}
		byRevenue := strings.Contains(subject, "по выручке")
		products, err := aiReportProducts(tx, accID, off, p, byRevenue, limit, term)
		if err != nil {
			return nil, "", err
		}
		if term == "" {
			facts["topProducts"] = products
		} else {
			facts["productNameMatches"] = products
		}
		if top != nil || term != "" && len(products) != 0 {
			directAnswer = title + "Лидеры продаж по количеству"
			if term != "" {
				directAnswer = title + "Совпадения по названию, до 5 позиций"
			} else if byRevenue {
				directAnswer = title + "Лидеры продаж по выручке"
			}
			for i, product := range products {
				directAnswer += fmt.Sprintf("\n%d. %s · %s шт. · %s", i+1, product.Name, numberToString(product.Qty), rub(product.Revenue))
			}
			if len(products) == 0 {
				directAnswer = title + "За этот период нет продаж основных позиций."
			}
		}
	case containsAnyKw(subject, "расход", "затрат", "потрати"):
		rows, err := tx.Query(`SELECT COALESCE(NULLIF(TRIM(type),''),'Прочее'), SUM(ROUND(ROUND(amount,2)*100))/100.0
			FROM global_expenses WHERE account_id=? AND (?='' OR date(created_at,'localtime'`+off+`) BETWEEN ? AND ?)
			GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 5`, accID, p.from, p.from, p.to)
		if err != nil {
			return nil, "", err
		}
		defer rows.Close()
		types := make(map[string]float64)
		breakdown := ""
		for rows.Next() {
			var name string
			var amount float64
			if err := rows.Scan(&name, &amount); err != nil {
				return nil, "", err
			}
			name = assistantClip(name, 100)
			types[name] = amount
			breakdown += "\n• " + name + " · " + rub(amount)
		}
		if err := rows.Err(); err != nil {
			return nil, "", err
		}
		facts["expenseBreakdown"] = types
		if reportExpenses.MatchString(subject) {
			directAnswer = fmt.Sprintf("%sПотрачено **%s**. Расходы %s, закупки на склад %s.", title, rub(expenses+purchases), rub(expenses), rub(purchases))
			if breakdown != "" {
				directAnswer += "\nКрупнейшие статьи" + breakdown
			}
		}
	}
	return facts, directAnswer, nil
}

// Как в /analytics/employees, объединяем чеки по ID и берём имя на момент
// последней продажи в периоде. Удаление или переименование кассы не теряет чеки.
func aiCashierReport(tx *sql.Tx, account int, off string, period aiReportPeriod) (map[string]any, string, error) {
	rows, err := tx.Query(`WITH checks AS (
		SELECT IFNULL(s.employee_id,0) id, COALESCE(NULLIF(s.employee_name,''),e.name,'') name,
			ROUND(s.total*100) cents, ROW_NUMBER() OVER (
				PARTITION BY IFNULL(s.employee_id,0) ORDER BY datetime(s.created_at) DESC, s.id DESC
			) position
		FROM active_sales s LEFT JOIN employees e ON e.id=s.employee_id AND e.account_id=s.account_id
		WHERE s.account_id=? AND (?='' OR date(s.created_at,'localtime'`+off+`) BETWEEN ? AND ?)
	)
	SELECT id, MAX(name) FILTER (WHERE position=1), COUNT(*), SUM(cents)
	FROM checks GROUP BY id ORDER BY SUM(cents) DESC, id`, account, period.from, period.from, period.to)
	if err != nil {
		return nil, "", err
	}
	defer rows.Close()
	var total int64
	var count, groups int
	var lines []string
	for rows.Next() {
		var id, n int
		var name string
		var cents int64
		if err := rows.Scan(&id, &name, &n, &cents); err != nil {
			return nil, "", err
		}
		count += n
		groups++
		total += cents
		if groups > 10 {
			continue
		}
		if id == 0 {
			name = "Без продавца"
		} else if strings.TrimSpace(name) == "" {
			name = fmt.Sprintf("Касса №%d", id)
		} else {
			name = fmt.Sprintf("%s · №%d", assistantClip(name, 60), id)
		}
		lines = append(lines, fmt.Sprintf("• %s · %s · чеков %d", name, aiReportRub(float64(cents)/100), n))
	}
	if err := rows.Err(); err != nil {
		return nil, "", err
	}
	revenue := float64(total) / 100
	facts := map[string]any{"from": period.from, "to": period.to, "salesCount": count, "revenue": revenue}
	title := "**" + period.label() + "**\n"
	if count == 0 {
		return facts, title + "За этот период нет продаж.", nil
	}
	if groups > len(lines) {
		lines = append(lines, fmt.Sprintf("Показаны первые %d из %d по выручке.", len(lines), groups))
	}
	return facts, fmt.Sprintf("%sВыручка %s · чеков %d\n%s", title, aiReportRub(revenue), count, strings.Join(lines, "\n")), nil
}
