package main

import (
	"net/http"
	"sort"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"
)

type employeeSalesTotals struct {
	orders                                   int
	revenue, cash, transfer, debt, discounts int64 // копейки
	qty                                      float64
}

func (s *employeeSalesTotals) add(amount, discount int64, qty float64, payment string) {
	s.orders++
	s.revenue += amount
	s.discounts += discount
	s.qty += qty
	switch payment {
	case "cash":
		s.cash += amount
	case "transfer":
		s.transfer += amount
	case "debt":
		s.debt += amount
	}
}

func (s employeeSalesTotals) values() gin.H {
	average := 0.0
	if s.orders > 0 {
		average = float64(s.revenue) / 100 / float64(s.orders)
	}
	return gin.H{
		"orders": s.orders, "revenue": float64(s.revenue) / 100, "aov": average,
		"cash": float64(s.cash) / 100, "transfer": float64(s.transfer) / 100, "debt": float64(s.debt) / 100,
		"discounts": float64(s.discounts) / 100, "itemsSold": s.qty,
	}
}

// GET /analytics/employees?from=&to=
// Берём одну строку на чек. Сводка, продавцы и все графики строятся по одному
// снимку базы, даже если во время загрузки кассир пробивает следующий заказ.
func getEmployeeAnalytics(c *gin.Context) {
	if !requireManager(c) {
		return
	}
	if !validReportPeriod(c.Query("from"), c.Query("to")) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Проверьте даты отчёта"})
		return
	}
	where, args, off, err := salesFilter(c)
	if err != nil {
		financeReadFailed(c)
		return
	}
	if raw, ok := c.GetQuery("employeeId"); ok {
		id, err := strconv.Atoi(raw)
		if err != nil || id < 0 {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Проверьте номер кассы"})
			return
		}
		employeeSalesHistory(c, id, where, args)
		return
	}
	rows, err := db.Query(`
		SELECT IFNULL(s.employee_id,0), COALESCE(NULLIF(s.employee_name,''),e.name,''), IFNULL(e.created_at,''),
			IFNULL(s.employee_id,0)>0 AND e.id IS NULL,
			IFNULL(s.payment_type,''), ROUND(s.total*100), ROUND(IFNULL(s.discount_amount,0)*100),
			IFNULL((SELECT SUM(si.qty) FROM sale_items si WHERE si.sale_id=s.id),0),
			s.created_at, strftime('%s',s.created_at), date(s.created_at,'localtime'`+off+`),
			strftime('%H',s.created_at,'localtime'), strftime('%w',s.created_at,'localtime'`+off+`)
		FROM active_sales s
		LEFT JOIN employees e ON e.id=s.employee_id AND e.account_id=s.account_id
		WHERE `+strings.Join(where, " AND ")+`
		ORDER BY s.id DESC`, args...)
	if err != nil {
		financeReadFailed(c)
		return
	}
	defer rows.Close()

	type seller struct {
		employeeSalesTotals
		name, hired, lastSale string
		deleted               bool
		biggest, lastTime     int64
	}
	type bucket struct {
		revenue int64
		orders  int
	}
	var total employeeSalesTotals
	team := make(map[int]*seller)
	daily := make(map[string]*bucket)
	var hours [24]bucket
	var weekdays [7]int64
	for rows.Next() {
		var id, hour, weekday int
		var amount, discount, timestamp int64
		var name, hired, payment, created, day string
		var deleted bool
		var qty float64
		if err := rows.Scan(&id, &name, &hired, &deleted, &payment, &amount, &discount, &qty, &created, &timestamp, &day, &hour, &weekday); err != nil || hour < 0 || hour >= len(hours) || weekday < 0 || weekday >= len(weekdays) {
			financeReadFailed(c)
			return
		}
		// Группируем по id, включая удалённых продавцов. При смене имени
		// показываем последнее за выбранный период, не дробя выручку.
		if team[id] == nil {
			team[id] = &seller{name: "Без продавца", hired: hired, deleted: deleted}
		}
		person := team[id]
		person.add(amount, discount, qty, payment)
		total.add(amount, discount, qty, payment)
		if person.orders == 1 || timestamp > person.lastTime {
			person.lastSale, person.lastTime = created, timestamp
			if id > 0 && strings.TrimSpace(name) != "" {
				person.name = name
			}
		}
		if amount > person.biggest {
			person.biggest = amount
		}
		if daily[day] == nil {
			daily[day] = &bucket{}
		}
		daily[day].revenue += amount
		daily[day].orders++
		hours[hour].revenue += amount
		hours[hour].orders++
		weekdays[weekday] += amount
	}
	if rows.Err() != nil {
		financeReadFailed(c)
		return
	}

	employees := make([]gin.H, 0, len(team))
	for id, person := range team {
		row := person.values()
		row["id"], row["name"], row["hireDate"] = id, person.name, person.hired
		row["deleted"] = person.deleted
		row["lastSaleAt"], row["biggestSale"] = person.lastSale, float64(person.biggest)/100
		row["share"] = 0.0
		if total.revenue > 0 {
			row["share"] = float64(person.revenue) / float64(total.revenue) * 100
		}
		employees = append(employees, row)
	}
	sort.Slice(employees, func(i, j int) bool {
		a, b := employees[i], employees[j]
		if a["revenue"] == b["revenue"] {
			return a["id"].(int) < b["id"].(int)
		}
		return a["revenue"].(float64) > b["revenue"].(float64)
	})
	trend := make([]gin.H, 0, len(daily))
	for date, b := range daily {
		trend = append(trend, gin.H{"date": date, "revenue": float64(b.revenue) / 100, "orders": b.orders})
	}
	sort.Slice(trend, func(i, j int) bool { return trend[i]["date"].(string) < trend[j]["date"].(string) })
	byHour := make([]gin.H, len(hours))
	for h, b := range hours {
		byHour[h] = gin.H{"hour": h, "revenue": float64(b.revenue) / 100, "orders": b.orders}
	}
	byWeekday := make([]gin.H, len(weekdays))
	for day, amount := range weekdays {
		byWeekday[day] = gin.H{"weekday": day, "revenue": float64(amount) / 100}
	}
	totals := total.values()
	totals["activeEmployees"] = len(employees)
	c.JSON(http.StatusOK, gin.H{"totals": totals, "employees": employees, "trend": trend, "byHour": byHour, "byWeekday": byWeekday})
}

// История кассы использует те же границы рабочего дня, что и сводка.
// ID остаётся в продажах даже после удаления профиля. 0 — чеки без кассы.
func employeeSalesHistory(c *gin.Context, id int, where []string, args []any) {
	const pageSize = 20
	where = append(where, "IFNULL(s.employee_id,0) = ?")
	args = append(args, id)
	if raw, ok := c.GetQuery("before"); ok {
		before := parsePositiveInt(raw)
		if before == 0 {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Проверьте номер чека"})
			return
		}
		where = append(where, "s.id < ?")
		args = append(args, before)
	}
	page := "s.id IN (SELECT s.id FROM active_sales s WHERE " + strings.Join(where, " AND ") + " ORDER BY s.id DESC LIMIT ?)"
	sales, err := querySalesWhere([]string{page}, append(args, pageSize+1))
	if err != nil {
		financeReadFailed(c)
		return
	}
	more := len(sales) > pageSize
	if more {
		sales = sales[:pageSize]
	}
	c.JSON(http.StatusOK, gin.H{"sales": sales, "hasMore": more})
}
