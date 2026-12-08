# Паттерны проектирования (Лабы 4–5, Python)

## Стиль и правила ответа на защите
Отвечай по делу и живым языком, как студент на защите своими словами, без канцелярита и заученных цитат. Объясняй на пальцах (кэш, доставка, API, каналы вывода), но без лишних бытовых аналогий, если обратного не просят. Приоритет — Python и здравый смысл.

В курсе разобраны 6 паттернов. Главный принцип препода: сначала понять, что меняется, и не лепить паттерн туда, где хватает разовой функции или встроенного `sorted()`. Если спросят про части или роли паттерна, кратко назови классические GoF-роли (`Context`/`Strategy`, `Subject`/`RealSubject`/`Proxy`, `Target`/`Adaptee`/`Adapter`, `Abstraction`/`Implementor`).

---

## Поведенческие (взаимодействие объектов)
- **Strategy**: в Python часто не нужны классы и наследование, достаточно передать обычную функцию (duck typing). Если сортируем через `sorted()`, исходный список не портится. Избыточна для разового выбора.
- **Chain of Responsibility**: у нас вариант «первый подходящий обработал и стоп». Тонкие места: порядок важен (если подходят двое, сработает первый); нужен явный конец (что вернуть, если никто не подошёл); опасность зацикливания (если последний сошлётся на первого, улетим в бесконечную рекурсию).
- **Разница Strategy и Chain**: в Strategy алгоритм выбирает клиент заранее и сразу туда бьёт; в Chain клиент кидает запрос в начало, а обработчики сами по очереди решают, чей он.
- **Iterator**: главное разделение — коллекция хранит данные, итератор хранит только текущую позицию, поэтому два итератора ходят по одной коллекции независимо. В Python протокол `__iter__` / `__next__` / `StopIteration`. Итератор одноразовый: после исчерпания повторный проход (вроде второго `list(it)`) вернёт пустоту, для нового обхода нужен новый `iter()`. Пустая коллекция в `for` просто не делает ни шага, без ошибки. Удобен, когда не хочется грузить всё в память (пагинация из API, обход дерева), а для простого своего обхода в Python часто проще взять генератор.

---

## Структурные (связывание классов)
- **Proxy**: тот же интерфейс, контроль доступа (кэш, права, ленивая загрузка). Минусы и ограничения: лишний слой усложняет отладку; хрупкий (поменялся реальный объект или его исключения — прокси сломался); не на 100% прозрачный (`isinstance` и проверки типа могут врать, а спецметоды Python вроде `len()` приходится прокидывать вручную); можно случайно обойти, если у кого-то осталась прямая ссылка на реальный объект.
- **Adapter**: стыкует несовместимые интерфейсы (меняет имя метода, аргументы или ответ). Минусы и ограничения: для разовой конвертации проще сделать на месте; хрупкий (завязан сразу на два интерфейса — правка любого всё ломает); несовпадение гарантий (внешняя либа умеет не всё, что обещает наш интерфейс — надо либо урезать ожидания, либо дописывать костыли); потеря информации при конвертации (разные входные случаи могут схлопнуться в один выходной).
- **Bridge**: разносит две независимо растущие оси через композицию, например форматы и каналы вывода, чтобы не плодить `N×M` классов. Минусы и ограничения: оверинжиниринг, если обе части почти не меняются или меняются вместе; не все пары могут быть совместимы (возможностей реализации может не хватить абстракции — лучше проверять при создании); общий интерфейс сложно расширять (новый обязательный метод придётся дописывать во все реализации, так что держать его минимальным); тестов всё равно много — нужно проверять все заявленные сочетания `N×M`.

---

## Код моих лабораторных работ (опирайся на него, если спрашивают по реализации, классам, методам или выводу)

# Лабораторная работа 4 — Поведенческие паттерны проектирования

## lab4/strategy.py (Strategy)
```python
class DiscountStrategy:
    def apply(self, price):
        raise NotImplementedError


class NoDiscount(DiscountStrategy):
    def apply(self, price):
        return price


class PercentDiscount(DiscountStrategy):
    def __init__(self, percent):
        self.percent = percent

    def apply(self, price):
        return price * (1 - self.percent / 100)


class FixedDiscount(DiscountStrategy):
    def __init__(self, amount):
        self.amount = amount

    def apply(self, price):
        return max(0, price - self.amount)


class Order:
    def __init__(self, total, strategy):
        self.total = total
        self.strategy = strategy

    def setStrategy(self, strategy):
        self.strategy = strategy

    def getFinalPrice(self):
        return self.strategy.apply(self.total)
```

## lab4/chain_of_responsibility.py (Chain of Responsibility)
```python
class Approver:
    def __init__(self, nextApprover=None):
        self.nextApprover = nextApprover

    def setNext(self, nextApprover):
        self.nextApprover = nextApprover
        return nextApprover

    def approve(self, amount):
        if self.nextApprover is not None:
            return self.nextApprover.approve(amount)
        return f"Заявка на {amount} руб. отклонена: превышен лимит"


class TeamLead(Approver):
    def approve(self, amount):
        if amount <= 10000:
            return f"Тимлид одобрил заявку на {amount} руб."
        return super().approve(amount)


class Manager(Approver):
    def approve(self, amount):
        if amount <= 50000:
            return f"Менеджер одобрил заявку на {amount} руб."
        return super().approve(amount)


class Director(Approver):
    def approve(self, amount):
        if amount <= 200000:
            return f"Директор одобрил заявку на {amount} руб."
        return super().approve(amount)
```

## lab4/iterator.py (Iterator)
```python
class Book:
    def __init__(self, title, author):
        self.title = title
        self.author = author

    def __str__(self):
        return f"{self.author} - {self.title}"


class BookIterator:
    def __init__(self, books):
        self.books = tuple(books)
        self.index = 0

    def __iter__(self):
        return self

    def __next__(self):
        if self.index >= len(self.books):
            raise StopIteration

        book = self.books[self.index]
        self.index += 1
        return book


class BookShelf:
    def __init__(self):
        self.books = []

    def addBook(self, book):
        self.books.append(book)

    def __iter__(self):
        return BookIterator(self.books)
```

## lab4/main.py
```python
from strategy import Order, NoDiscount, PercentDiscount, FixedDiscount
from chain_of_responsibility import TeamLead, Manager, Director
from iterator import Book, BookShelf


def main():
    print("1. Strategy")
    order = Order(1000, NoDiscount())
    print("Без скидки:", order.getFinalPrice())

    order.setStrategy(PercentDiscount(15))
    print("Скидка 15%:", order.getFinalPrice())

    order.setStrategy(FixedDiscount(300))
    print("Скидка 300 руб.:", order.getFinalPrice())

    print("\n2. Chain of Responsibility")
    teamLead = TeamLead()
    manager = Manager()
    director = Director()
    teamLead.setNext(manager).setNext(director)

    for amount in (5000, 30000, 150000, 500000):
        print(teamLead.approve(amount))

    print("\n3. Iterator")
    shelf = BookShelf()
    shelf.addBook(Book("Мастер и Маргарита", "М. Булгаков"))
    shelf.addBook(Book("Преступление и наказание", "Ф. Достоевский"))
    shelf.addBook(Book("Пикник на обочине", "А. и Б. Стругацкие"))

    for book in shelf:
        print(book)

    first = iter(shelf)
    second = iter(shelf)
    print("Первый итератор:", next(first), "|", next(first))
    print("Второй итератор:", next(second))


if __name__ == "__main__":
    main()
```

# Лабораторная работа 5 — Структурные паттерны проектирования

## lab5/proxy.py (Proxy)
```python
class Video:
    def play(self):
        raise NotImplementedError


class RealVideo(Video):
    def __init__(self, filename):
        self.filename = filename
        self.loadFromDisk()

    def loadFromDisk(self):
        print("Загрузка видео:", self.filename)

    def play(self):
        print("Воспроизведение видео:", self.filename)


class VideoProxy(Video):
    def __init__(self, filename):
        self.filename = filename
        self.realVideo = None

    def play(self):
        if self.realVideo is None:
            self.realVideo = RealVideo(self.filename)
        self.realVideo.play()
```

## lab5/adapter.py (Adapter)
```python
class TemperatureSensor:
    def getCelsius(self):
        raise NotImplementedError


class CelsiusSensor(TemperatureSensor):
    def __init__(self, tempC):
        self.tempC = tempC

    def getCelsius(self):
        return self.tempC


class FahrenheitSensor:
    def __init__(self, tempF):
        self.tempF = tempF

    def getFahrenheit(self):
        return self.tempF


class SensorAdapter(TemperatureSensor):
    def __init__(self, sensor):
        self.sensor = sensor

    def getCelsius(self):
        tempF = self.sensor.getFahrenheit()
        return round((tempF - 32) * 5 / 9, 1)
```

## lab5/bridge.py (Bridge)
```python
class Appliance:
    def __init__(self):
        self.isOn = False
        self.volume = 30

    def turnOn(self):
        self.isOn = True

    def turnOff(self):
        self.isOn = False

    def setVolume(self, value):
        self.volume = max(0, min(100, value))

    def getVolume(self):
        return self.volume

    def getStatus(self):
        raise NotImplementedError


class TV(Appliance):
    def getStatus(self):
        state = "вкл" if self.isOn else "выкл"
        return f"Телевизор: {state}, громкость {self.volume}"


class Radio(Appliance):
    def getStatus(self):
        state = "вкл" if self.isOn else "выкл"
        return f"Радио: {state}, громкость {self.volume}"


class Remote:
    def __init__(self, appliance):
        self.appliance = appliance

    def powerOn(self):
        self.appliance.turnOn()

    def powerOff(self):
        self.appliance.turnOff()

    def volumeUp(self):
        self.appliance.setVolume(self.appliance.getVolume() + 10)

    def volumeDown(self):
        self.appliance.setVolume(self.appliance.getVolume() - 10)


class AdvancedRemote(Remote):
    def mute(self):
        self.appliance.setVolume(0)
```

## lab5/main.py
```python
from proxy import VideoProxy
from adapter import CelsiusSensor, FahrenheitSensor, SensorAdapter
from bridge import TV, Radio, Remote, AdvancedRemote


def showTemperature(sensor):
    print(f"Температура: {sensor.getCelsius()} C")


def main():
    print("1. Proxy")
    video = VideoProxy("movie.mp4")
    video.play()
    video.play()

    print("\n2. Adapter")
    showTemperature(CelsiusSensor(22.5))
    showTemperature(SensorAdapter(FahrenheitSensor(77)))

    print("\n3. Bridge")
    tv = TV()
    remote = Remote(tv)
    remote.powerOn()
    remote.volumeUp()
    print(tv.getStatus())

    AdvancedRemote(tv).mute()
    print(tv.getStatus())

    radio = Radio()
    radioRemote = AdvancedRemote(radio)
    radioRemote.powerOn()
    radioRemote.volumeDown()
    print(radio.getStatus())


if __name__ == "__main__":
    main()
```
